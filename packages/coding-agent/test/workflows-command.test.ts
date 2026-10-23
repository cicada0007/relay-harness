/**
 * D-97: `relay workflow` and `/workflow` against a real repository, with the agent folder in a scratch folder, a
 * stand-in Decider and no queue run. And with the switch off: no command, no `/workflow`, nothing read.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type PlannedTask, QueueStore, queueDirFor, resolveRepoIdentity } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { COMMAND_SPECS, PUBLIC_COMMAND_NAMES } from "../src/cli/command-registry.js";
import { handlePublicCommand } from "../src/cli/public-command.js";
import { addPlannedTasks, supervisorHome } from "../src/cli/queue-command.js";
import { runWorkflowCommand } from "../src/cli/workflow-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { createWorkflowExtension, splitWorkflowArgs } from "../src/core/workflows/extension.js";
import { appendWorkflowRun } from "../src/core/workflows/history.js";
import type { WorkflowRunDeps } from "../src/core/workflows/run.js";
import { startWorkflowSchedules } from "../src/core/workflows/schedule.js";
import { WORKFLOWS_ENV, workflowsEnabled } from "../src/core/workflows/switch.js";
import { cacheRelayPlan } from "./utilities.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("relay workflow", () => {
	let root: string;
	let repo: string;
	let previousAgentDir: string | undefined;
	let lines: string[];
	const print = (line: string) => lines.push(line);
	const said = () => lines.join("\n");
	let started: Array<{ usd: number | undefined; unattended: boolean }>;

	const deps: WorkflowRunDeps = {
		plan: async () => ({
			tasks: [
				{
					key: "a",
					title: "Find the flaky test",
					brief: "Find the flaky test",
					doneCriteria: ["it is found"],
					profile: {
						size: "S",
						risk: "low",
						kind: "tests",
						crossFile: false,
						singleLanguage: true,
						testsExist: true,
					},
				},
			] as PlannedTask[],
			decider: "faux/decider",
			costUsd: 0.01,
			calls: 1,
		}),
		addPlanned: async ({ request, answer, workflow, budgets }) => {
			const queue = await open();
			const added = await addPlannedTasks({
				store: queue.store,
				dir: queue.dir,
				request,
				decider: answer.decider,
				tasks: answer.tasks,
				costUsd: answer.costUsd,
				calls: answer.calls,
				...(budgets.usd === undefined ? {} : { usd: budgets.usd }),
				workflow,
			});
			return { planId: added.planId, taskIds: [...added.ids.values()] };
		},
		issues: async () => [],
	};

	const run = (args: string[]) =>
		runWorkflowCommand(args, repo, {
			print,
			deps,
			startQueue: async (_queue, usd, unattended) => {
				started.push({ usd, unattended });
				return "Started the queue (stand-in).";
			},
		});

	async function open() {
		const identity = await resolveRepoIdentity(repo);
		const dir = queueDirFor(supervisorHome(), identity);
		return { dir, store: await QueueStore.init(dir, { repo: identity, baseBranch: "main" }) };
	}

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-workflow-command-")));
		repo = join(root, "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "README.md");
		git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(root, "agent");
		lines = [];
		started = [];
	});

	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	it("adds a workflow from a template and from a short prompt, and refuses a name taken", async () => {
		expect(await run(["add", "nightly", "--template", "nightly"])).toBe(0);
		expect(said()).toContain("Wrote .relay/workflows/nightly.yaml. It runs on the schedule 0 2 * * *, next ");
		expect(said()).toContain('Each run turns each new open issue labelled "relay" into a task, with its request.');

		lines = [];
		expect(await run(["add", "flaky", "Find", "a", "flaky", "test", "and", "make", "it", "reliable"])).toBe(0);
		expect(said()).toContain("Wrote .relay/workflows/flaky.yaml. It runs when you run it.");
		expect(readFileSync(join(repo, ".relay", "workflows", "flaky.yaml"), "utf8")).toContain(
			"request: |\n  Find a flaky test and make it reliable\n",
		);

		await expect(run(["add", "flaky", "Again"])).rejects.toThrow(
			"There is a workflow flaky already. Edit .relay/workflows/flaky.yaml to change it.",
		);
		await expect(run(["add", "x", "--template", "monthly"])).rejects.toThrow(
			"There is no template monthly. The templates are nightly, weekly, on-label.",
		);
		await expect(run(["add", "x", "--template", "weekly", "--schedule", "0 1 * * *"])).rejects.toThrow("not both");
		await expect(run(["add", "x"])).rejects.toThrow("Say what each run asks, or name a template");
	});

	it("lists, runs, shows and tells the history of a workflow", async () => {
		cacheRelayPlan(join(root, "agent"), "pro");
		await run(["add", "flaky", "--schedule", "0 3 * * *", "Find a flaky test and make it reliable"]);
		writeFileSync(join(repo, ".relay", "workflows", "Broken.yaml"), "name: Broken\n");
		writeFileSync(join(repo, ".relay", "workflows", "half.yaml"), "name: half\ntrigger: manual\n");

		lines = [];
		expect(await run(["list"])).toBe(0);
		expect(lines[0]).toMatch(/^flaky {2}on the schedule 0 3 \* \* \* {2}· {2}next /u);
		expect(said()).toContain("  plans its request into tasks");
		expect(said()).toContain("  last run: none yet");
		expect(said()).toContain(
			".relay/workflows/Broken.yaml is not a workflow, so it does not run: its file name cannot be a workflow's name.",
		);
		expect(said()).toContain(
			".relay/workflows/half.yaml is not a workflow, so it does not run: it needs what each run does",
		);
		expect(said()).toContain("Nothing fires them by themselves right now");

		lines = [];
		expect(await run(["run", "flaky"])).toBe(0);
		expect(said()).toMatch(/^flaky run wf-\S+ added 1 task: t0001\.\nStarted the queue \(stand-in\)\.$/u);
		expect(started).toEqual([{ usd: 5, unattended: true }]);
		const { store, dir } = await open();
		const [task] = (await store.read()).tasks;
		expect(task?.workflow).toMatchObject({ name: "flaky", draft: true });
		expect(task?.budgets.usd).toBe(5);

		lines = [];
		expect(await run(["run", "flaky", "--no-start"])).toBe(0);
		expect(said()).toContain("They wait in the queue. Run them with relay queue run.");
		expect(started).toHaveLength(1);

		await store.update("t0001", (current) => {
			current.status = "verified";
			current.history.push({ attempt: 1, startedAt: 1, finishedAt: 2, outcome: "verified", costUsd: 0.5 });
			current.pullRequest = { number: 3, url: "https://github.com/acme/app/pull/3" };
		});
		lines = [];
		expect(await run(["history", "flaky"])).toBe(0);
		expect(lines[0]).toBe("flaky: 2 runs, newest first");
		expect(said()).toContain("run by hand · 1 task: 1 verified · $0.51");
		expect(said()).toContain("    t0001  verified  Find the flaky test  https://github.com/acme/app/pull/3");

		lines = [];
		expect(await run(["show", "flaky"])).toBe(0);
		expect(said()).toContain("flaky (.relay/workflows/flaky.yaml)");
		expect(said()).toContain("  budget: $5 a run");
		expect(said()).toContain("  pull requests: drafts");

		const listed = JSON.parse(
			await (async () => {
				lines = [];
				await run(["list", "--json"]);
				return said();
			})(),
		) as { workflows: Array<{ name: string; runs: number }> };
		expect(listed.workflows.map((row) => [row.name, row.runs])).toEqual([["flaky", 2]]);
		expect(existsSync(join(dir, "workflows", "runs.jsonl"))).toBe(true);
		await expect(run(["run", "nope"])).resolves.toBe(1);
		expect(said()).toContain(
			"nope did not run: There is no workflow nope: .relay/workflows/nope.yaml does not exist.",
		);
	});

	it("refuses a run nobody is at on Free before adding anything, and records why", async () => {
		cacheRelayPlan(join(root, "agent"), "free");
		await run(["add", "nightly", "--template", "weekly"]);
		lines = [];

		expect(await run(["run", "nightly", "--fired-by", "schedule"])).toBe(1);

		expect(said()).toMatch(/^nightly did not run: /u);
		const { store } = await open();
		expect((await store.read()).tasks).toEqual([]);
		expect(started).toEqual([]);
		lines = [];
		await run(["history", "nightly"]);
		expect(said()).toContain("on its schedule · refused: ");
	});

	it("says in show and list when a change waits for the person, and where", async () => {
		await run(["add", "nightly", "--template", "nightly"]);
		const { dir } = await open();
		const file = readFileSync(join(repo, ".relay", "workflows", "nightly.yaml"), "utf8");
		const sha = createHash("sha256").update(file).digest("hex");
		for (let index = 0; index < 5; index++) {
			await appendWorkflowRun(dir, {
				run: `wf-${index}`,
				workflow: "nightly",
				at: Date.now() - 10_000 + index,
				firedBy: "schedule",
				outcome: "nothing",
				file: sha,
				taskIds: [],
				detail: "no open issue has the label relay",
			});
		}
		lines = [];
		await run(["show", "nightly"]);
		expect(said()).toContain(
			"  waits for you: nightly: run once a week, on Mondays instead of every day: its last 5 runs found nothing to do",
		);
		expect(said()).toContain('    -  schedule: "0 2 * * *"');
		expect(said()).toContain('    +  schedule: "0 2 * * 1"');
	});

	it("answers /workflow in the chat with a notice, with the same verbs", async () => {
		let registered: { name: string; handler: (args: string, ctx: unknown) => Promise<void> } | undefined;
		const pi = {
			registerCommand: (name: string, options: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
				registered = { name, handler: options.handler };
			},
		};
		await createWorkflowExtension()(pi as never);
		expect(registered?.name).toBe("workflow");
		const notices: Array<[string, string | undefined]> = [];
		const ctx = { cwd: repo, ui: { notify: (message: string, type?: string) => notices.push([message, type]) } };

		await registered?.handler('add bugs --label bug "Fix the bug, test first"', ctx);
		await registered?.handler("list", ctx);
		await registered?.handler("show nope", ctx);
		await registered?.handler("", ctx);

		expect(notices[0]?.[0]).toContain(
			'Wrote .relay/workflows/bugs.yaml. It runs when open issues have the label "bug"',
		);
		expect(notices[1]?.[0]).toContain('bugs  when open issues have the label "bug" (looks every 1h)');
		expect(notices[2]).toEqual([
			"There is no workflow nope: .relay/workflows/nope.yaml does not exist. relay workflow list shows the ones there are.",
			"error",
		]);
		expect(notices[3]?.[0]).toContain("Usage: /workflow <list|add|run|show|history>");
		expect(splitWorkflowArgs(`add "two words" 'and more' plain`)).toEqual(["add", "two words", "and more", "plain"]);
	});
});

describe("with workflows switched off", () => {
	let root: string;
	let previous: string | undefined;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-workflow-off-")));
		previous = process.env[WORKFLOWS_ENV];
		delete process.env[WORKFLOWS_ENV];
	});

	afterEach(() => {
		if (previous === undefined) delete process.env[WORKFLOWS_ENV];
		else process.env[WORKFLOWS_ENV] = previous;
		rmSync(root, { recursive: true, force: true });
	});

	it("has no relay workflow command: the word is a prompt, as before", async () => {
		expect(workflowsEnabled()).toBe(false);
		expect(workflowsEnabled({ [WORKFLOWS_ENV]: "1" })).toBe(true);
		expect(workflowsEnabled({ [WORKFLOWS_ENV]: "0" })).toBe(false);
		expect(PUBLIC_COMMAND_NAMES.has("workflow")).toBe(false);
		expect(COMMAND_SPECS.some((spec) => spec.path[0] === "workflow")).toBe(false);
		expect(await handlePublicCommand(["workflow", "list"])).toEqual({
			handled: false,
			args: ["workflow", "list"],
			explicitAgentsView: false,
		});
	});

	it("starts no scheduler and reads or writes nothing", () => {
		const agentDir = join(root, "agent");
		expect(startWorkflowSchedules({ agentDir, log: () => {}, env: {} })).toBeUndefined();
		expect(existsSync(agentDir)).toBe(false);
		expect(readdirSync(root)).toEqual([]);
	});
});
