/**
 * D-97: the workflow file. Every template and every file Relay writes passes the schema; every problem is one sentence
 * naming the field.
 */

import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { RELAY_ARCH } from "../src/core/arch/relay-arch.generated.js";
import {
	checkWorkflowName,
	describeTrigger,
	parseWorkflow,
	WORKFLOW_LIMITS,
	WORKFLOW_SCHEMA,
	WorkflowFileError,
} from "../src/core/workflows/format.js";
import { promptText, templateEntries, templateText, WORKFLOW_TEMPLATES } from "../src/core/workflows/templates.js";

function problems(text: string, name = "w"): string[] {
	try {
		parseWorkflow(text, `.relay/workflows/${name}.yaml`, name);
	} catch (error) {
		if (error instanceof WorkflowFileError) return error.problems;
		throw error;
	}
	return [];
}

const BASE = "name: w\ntrigger: manual\nrequest: Fix the flaky tests.\n";

describe("the workflow file", () => {
	it("reads every built-in template, under any name, and the schema agrees", () => {
		for (const template of WORKFLOW_TEMPLATES) {
			const workflow = parseWorkflow(template.text, `${template.name}.yaml`, template.name);
			expect(workflow.trigger.kind).toBe(template.trigger);
			expect(Value.Check(WORKFLOW_SCHEMA, parse(template.text))).toBe(true);
			const renamed = templateText(template.name, "mine");
			expect(parseWorkflow(renamed, "mine.yaml", "mine").name).toBe("mine");
			// The template's comments stay in the copy.
			expect(renamed).toContain("# A saved workflow (D-97).");
		}
	});

	it("fills in the defaults: a draft pull request, no extra checks, the default polling", () => {
		const workflow = parseWorkflow("name: w\ntrigger:\n  issue-label: bug\n", "w.yaml", "w");
		expect(workflow).toEqual({
			name: "w",
			trigger: { kind: "issue-label", label: "bug", poll: WORKFLOW_LIMITS.defaultPoll },
			issues: { label: "bug" },
			budget: {},
			checks: { add: [] },
			results: { pr: "draft" },
		});
		expect(describeTrigger(workflow.trigger)).toBe('when open issues have the label "bug" (looks every 1h)');
	});

	it("reads tasks that build on several others", () => {
		const workflow = parseWorkflow(
			[
				"name: w",
				"trigger:",
				'  schedule: "0 2 * * *"',
				"tasks:",
				"  - id: a",
				"    title: A",
				"  - id: b",
				"    title: B",
				"  - id: c",
				"    title: C",
				"    after: [a, b]",
				"budget:",
				"  usd: 4",
				"  turns: 60",
				"checks:",
				"  add: [npm run lint]",
				"results:",
				"  pr: ready",
			].join("\n"),
			"w.yaml",
			"w",
		);
		expect(workflow.tasks?.map((task) => [task.id, task.after, task.brief])).toEqual([
			["a", [], "A"],
			["b", [], "B"],
			["c", ["a", "b"], "C"],
		]);
		expect(workflow.budget).toEqual({ usd: 4, turns: 60 });
		expect(workflow.checks.add).toEqual(["npm run lint"]);
		expect(workflow.results.pr).toBe("ready");
	});

	it("says every problem in plain words, naming the field", () => {
		expect(problems("name: w\ntrigger: manual\nrequest: x\nnmae: y\n")).toEqual([
			"`nmae` is not a workflow field. The fields are name, description, trigger, request, tasks, issues, budget, checks, results.",
		]);
		expect(problems("trigger: manual\nrequest: x\n")).toEqual([
			"it needs a `name:`, the name `relay workflow run` takes.",
		]);
		expect(problems(BASE.replace("name: w", "name: other"))).toEqual([
			'name is "other", but the file is called w.yaml: make them the same.',
		]);
		expect(problems("name: w\nrequest: x\n")).toEqual([
			"it needs a `trigger:` saying when it runs: `manual`, `schedule:` or `issue-label:`.",
		]);
		expect(problems("name: w\ntrigger: nightly\nrequest: x\n")).toEqual([
			'trigger "nightly" is not one Relay knows: use `manual`, `schedule:` or `issue-label:`.',
		]);
		expect(problems('name: w\ntrigger:\n  schedule: "in 5m"\nrequest: x\n')[0]).toContain(
			'trigger.schedule "in 5m" runs once; a workflow\'s schedule repeats',
		);
		expect(problems('name: w\ntrigger:\n  schedule: "every 30s"\nrequest: x\n')[0]).toContain("is too often");
		expect(problems('name: w\ntrigger:\n  schedule: "whenever"\nrequest: x\n')[0]).toContain(
			'trigger.schedule "whenever" is not a schedule Relay reads',
		);
		expect(problems("name: w\ntrigger:\n  schedule: '0 2 * * *'\n  poll: every 1h\nrequest: x\n")).toEqual([
			"trigger.poll is only for `issue-label:`: it says how often Relay looks for new issues.",
		]);
		expect(problems("name: w\ntrigger: manual\n")).toEqual([
			"it needs what each run does: a `request` to plan, a list of `tasks`, or `issues` with a label.",
		]);
		expect(problems("name: w\ntrigger: manual\nrequest: x\ntasks:\n  - id: a\n    title: A\n")[0]).toContain(
			"give `tasks`, or a `request`",
		);
		expect(problems("name: w\ntrigger:\n  issue-label: bug\nissues:\n  label: triage\n")[0]).toContain(
			'the trigger watches the label "bug" and issues takes "triage"',
		);
	});

	it("refuses tasks that build on a missing task, on themselves, twice the same, or in a circle", () => {
		const tasks = (lines: string[]) => problems(["name: w", "trigger: manual", "tasks:", ...lines].join("\n"));
		expect(tasks(["  - id: a", "    title: A", "    after: [b]"])).toEqual([
			'task a builds on "b", which is not one of its tasks.',
		]);
		expect(tasks(["  - id: a", "    title: A", "    after: a"])).toEqual(["task a builds on itself."]);
		expect(tasks(["  - id: a", "    title: A", "  - id: a", "    title: B"])).toEqual([
			'tasks[2].id "a" is used twice.',
		]);
		expect(
			tasks(["  - id: a", "    title: A", "    after: [b]", "  - id: b", "    title: B", "    after: [a]"]),
		).toEqual(["tasks a, b build on each other in a circle, so none could start."]);
		expect(tasks(["  - id: a"])).toEqual(["tasks[1] needs a `title:`."]);
	});

	it("only ever adds checks, and holds budgets to relay.arch's limits", () => {
		expect(problems(`${BASE}checks:\n  skip: [npm test]\n`)).toEqual([
			"checks has `skip`: a workflow can only add checks (`add:`), never turn one off or take one away.",
		]);
		expect(problems(`${BASE}budget:\n  usd: ${WORKFLOW_LIMITS.maxRunUsd + 1}\n`)).toEqual([
			`budget.usd is $${WORKFLOW_LIMITS.maxRunUsd + 1}; a run may spend at most $${WORKFLOW_LIMITS.maxRunUsd}.`,
		]);
		expect(problems(`${BASE}budget:\n  turns: 2.5\n`)).toEqual([
			"budget.turns should be a whole number of turns, such as 80.",
		]);
		expect(problems(`${BASE}results:\n  pr: merged\n`)).toEqual([
			"results should be `pr: draft` or `pr: ready`: how each task's pull request opens.",
		]);
		expect(WORKFLOW_LIMITS).toEqual(RELAY_ARCH.workflows?.limits);
	});

	it("keeps email for later, and refuses a newer version and YAML it cannot read", () => {
		expect(problems("name: w\ntrigger:\n  email: support@example.com\nrequest: x\n")).toEqual([
			"email triggers are reserved for later and do not run yet: use `manual`, `schedule:` or `issue-label:`.",
		]);
		expect(problems(`version: 2\n${BASE}`)).toEqual([
			"version 2 is newer than this Relay reads (1). Update Relay to run it.",
		]);
		expect(problems("name: w\ntrigger: [manual\n")[0]).toMatch(/^it is not YAML Relay can read: /u);
		expect(problems("name: w\nname: v\ntrigger: manual\nrequest: x\n")[0]).toMatch(
			/^it is not YAML Relay can read: /u,
		);
	});

	it("writes a file from a short prompt that it reads back", () => {
		const text = promptText({
			name: "flaky",
			prompt: "Find a flaky test and make it reliable",
			schedule: "0 3 * * *",
		});
		const workflow = parseWorkflow(text, "flaky.yaml", "flaky");
		expect(workflow).toMatchObject({
			name: "flaky",
			description: "Find a flaky test and make it reliable",
			trigger: { kind: "schedule", schedule: "0 3 * * *" },
			request: "Find a flaky test and make it reliable",
			budget: { usd: 5 },
			results: { pr: "draft" },
		});
		expect(Value.Check(WORKFLOW_SCHEMA, parse(text))).toBe(true);
		expect(
			parseWorkflow(promptText({ name: "bugs", prompt: "Fix it", label: "bug" }), "bugs.yaml", "bugs").trigger,
		).toEqual({
			kind: "issue-label",
			label: "bug",
			poll: "every 1h",
		});
		expect(() => promptText({ name: "x", prompt: "y", schedule: "0 1 * * *", label: "bug" })).toThrow("not both");
		expect(() => checkWorkflowName("Nightly")).toThrow("cannot be a workflow's name");
	});

	it("lists the templates in relay.arch with their hashes, so the central loop can propose changes to them", () => {
		expect(RELAY_ARCH.workflows?.templates).toEqual(templateEntries());
		expect(templateEntries().map((entry) => entry.name)).toEqual(["nightly", "weekly", "on-label"]);
	});
});
