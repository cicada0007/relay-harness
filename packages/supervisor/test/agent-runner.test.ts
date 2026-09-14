import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FauxProviderRegistration, fauxAssistantMessage, registerFauxProvider } from "@relay/ai";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AgentTaskRunner } from "../src/agent-runner.js";
import { QueueStore } from "../src/store.js";
import { runSupervisor } from "../src/supervisor.js";
import type { RunRequest, TaskRunner } from "../src/types.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("AgentTaskRunner driving real headless sessions", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let stateDir: string;
	let worktreesDir: string;
	let faux: FauxProviderRegistration;
	let store: QueueStore;

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "supervisor-agent-"));
		repo = join(root, "repo");
		agentDir = join(root, "agent");
		stateDir = join(root, "state");
		worktreesDir = join(root, "worktrees");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "README.md");
		git(repo, "commit", "-q", "-m", "base");

		faux = registerFauxProvider();
		const model = faux.getModel();
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					[model.provider]: {
						baseUrl: model.baseUrl,
						api: faux.api,
						apiKey: "faux-key",
						models: [{ id: model.id }],
					},
				},
			}),
		);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
		store = await QueueStore.init(stateDir, { baseBranch: "main" });
	});

	afterEach(() => {
		faux.unregister();
		rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 });
	});

	function createRunner(): AgentTaskRunner {
		const model = faux.getModel();
		return new AgentTaskRunner({
			agentDir,
			sessionDir: join(stateDir, "sessions"),
			model: `${model.provider}/${model.id}`,
			limits: { gateRetries: 1, maxContinuations: 2, maxTurns: 6 },
		});
	}

	function sessionFiles(): string[] {
		return readdirSync(join(stateDir, "sessions"), { recursive: true, encoding: "utf8" }).filter((path) =>
			path.endsWith(".jsonl"),
		);
	}

	it("completes a task through a session that runs in the task worktree", async () => {
		const model = faux.getModel();
		faux.setResponses([fauxAssistantMessage("The repository is healthy; nothing to change.")]);
		const task = await store.addTask({ prompt: "Confirm the repository is healthy", gates: ["true"] });
		const runner = createRunner();

		expect(await runner.preflight(repo)).toBe(`${model.provider}/${model.id}`);
		const summary = await runSupervisor({ repo, store, runner, worktreesDir });

		expect(summary).toEqual({ done: 1, blocked: 0, retried: 0, interrupted: 0, costUsd: 0 });
		const [saved] = (await store.read()).tasks;
		expect(saved.status).toBe("done");
		expect(saved.sessionFile).toBeDefined();
		const transcript = readFileSync(saved.sessionFile as string, "utf8");
		expect(transcript).toContain("Confirm the repository is healthy");
		expect(transcript).toContain(join(worktreesDir, task.id));
		expect(transcript).toContain("The repository is healthy");
	});

	it("resumes the same session with the gate failure on the next attempt", async () => {
		faux.setResponses(Array.from({ length: 12 }, (_, index) => fauxAssistantMessage(`working ${index}`)));
		await store.addTask({
			prompt: "Create marker.txt",
			gates: ["test -f marker.txt || (echo marker.txt is missing; exit 4)"],
			maxAttempts: 2,
		});
		const inner = createRunner();
		const requests: RunRequest[] = [];
		const runner: TaskRunner = {
			async run(request) {
				requests.push(request);
				if (request.attempt === 2) {
					writeFileSync(join(request.cwd, "marker.txt"), "created\n");
				}
				return inner.run(request);
			},
		};

		const summary = await runSupervisor({ repo, store, runner, worktreesDir });

		expect(summary).toEqual({ done: 1, blocked: 0, retried: 1, interrupted: 0, costUsd: 0 });
		const [saved] = (await store.read()).tasks;
		expect(requests).toHaveLength(2);
		expect(requests[1].task.sessionFile).toBe(saved.sessionFile);
		expect(requests[1].feedback).toContain("marker.txt is missing");
		expect(sessionFiles()).toHaveLength(1);
		const transcript = readFileSync(saved.sessionFile as string, "utf8");
		expect(transcript).toContain("Attempt 2 of 2");
		expect(transcript).toContain("marker.txt is missing");
		expect(git(repo, "show", `${saved.branch}:marker.txt`)).toBe("created");
	});

	it("reports a failed model call as a failed attempt", async () => {
		faux.setResponses([fauxAssistantMessage("", { stopReason: "error", errorMessage: "upstream exploded" })]);
		await store.addTask({ prompt: "Anything", gates: ["true"], maxAttempts: 1 });

		const summary = await runSupervisor({ repo, store, runner: createRunner(), worktreesDir });

		expect(summary.blocked).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(saved.history.map((entry) => entry.outcome)).toEqual(["error"]);
		expect(saved.lastFailure).toContain("upstream exploded");
	});

	it("stops an attempt that reaches its cost limit and records what it spent", async () => {
		const priced = fauxAssistantMessage("Working on it.");
		faux.setResponses([{ ...priced, usage: { ...priced.usage, cost: { ...priced.usage.cost, total: 0.6 } } }]);
		await store.addTask({ prompt: "Spend too much", gates: ["true"], maxAttempts: 1 });
		const model = faux.getModel();
		const runner = new AgentTaskRunner({
			agentDir,
			sessionDir: join(stateDir, "sessions"),
			model: `${model.provider}/${model.id}`,
			limits: { gateRetries: 1, maxContinuations: 2, maxTurns: 6, maxCostUsd: 0.5 },
		});

		const summary = await runSupervisor({ repo, store, runner, worktreesDir });

		expect(summary.blocked).toBe(1);
		expect(summary.costUsd).toBeCloseTo(0.6);
		const [saved] = (await store.read()).tasks;
		expect(saved.lastFailure).toContain("reaching its limit of $0.50 per attempt");
		expect(saved.history[0].costUsd).toBeCloseTo(0.6);
	});
});
