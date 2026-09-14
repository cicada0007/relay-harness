import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, fauxAssistantMessage } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AttemptSpend } from "../src/agent-runner.js";
import { QueueStore } from "../src/store.js";
import { runSupervisor } from "../src/supervisor.js";
import type { RunRequest, TaskRunner } from "../src/types.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function pricedMessage(costUsd: number): AssistantMessage {
	const message = fauxAssistantMessage("done");
	return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: costUsd } } };
}

describe("model spend", () => {
	let root: string;
	let repo: string;
	let worktreesDir: string;
	let store: QueueStore;

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "supervisor-spend-"));
		repo = join(root, "repo");
		worktreesDir = join(root, "worktrees");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "README.md");
		git(repo, "commit", "-q", "-m", "base");
		store = await QueueStore.init(join(root, "state"), { baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("stops starting attempts once the run has spent its budget, and records what each attempt spent", async () => {
		for (const name of ["a", "b", "c"]) {
			await store.addTask({ prompt: `Create ${name}`, gates: [`test -f ${name}.txt`] });
		}
		const requests: RunRequest[] = [];
		const runner: TaskRunner = {
			async run(request) {
				requests.push(request);
				writeFileSync(join(request.cwd, `${request.task.prompt.slice(-1)}.txt`), "x\n");
				request.onCost?.(0.6);
				return {};
			},
		};

		const summary = await runSupervisor({ repo, store, runner, worktreesDir, budgetUsd: 1 });

		expect(requests).toHaveLength(2);
		expect(summary.done).toBe(2);
		expect(summary.costUsd).toBeCloseTo(1.2);
		const tasks = (await store.read()).tasks;
		expect(tasks.map((task) => task.status)).toEqual(["done", "done", "pending"]);
		expect(tasks[0].history.at(-1)?.costUsd).toBe(0.6);
	});

	it("counts usage a subagent adds to the launching message after it ended, once per message", () => {
		const spend = new AttemptSpend();
		const launcher = pricedMessage(0.25);
		spend.add(launcher);
		spend.add(pricedMessage(0.5));
		spend.add(launcher);

		launcher.usage.cost.total += 1;

		expect(spend.costUsd).toBeCloseTo(1.75);
	});

	it("ignores a cost that is not a number", () => {
		const spend = new AttemptSpend();
		spend.add(pricedMessage(Number.NaN));
		spend.add(pricedMessage(0.1));

		expect(spend.costUsd).toBeCloseTo(0.1);
	});
});
