/**
 * A queue task's subagents (`rlm.run`) are built from the options their parent chose for them, as a chat's are
 * (main.ts): autonomous mode off, no task gates, no task goal. What they share with the attempt is the task's: its fixed
 * model (D-46), its pinned lessons (D-88), its sandbox (D-89), its service tier and its learning context (D-90).
 *
 * The attempt runs a real headless session against the faux provider. Its kernel is a local fake in a stand-in sandbox
 * that asks the host for `rlm.run` as the runtime's kernel does, so the subagent is made the way a task's agent makes one.
 */

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@relay/ai";
import {
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
} from "@relay/ai";
import { QueueStore, type TaskRoute } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR } from "../src/config.js";
import type { AgentSession } from "../src/core/agent-session.js";
import { AgentSessionRuntime } from "../src/core/agent-session-runtime.js";
import type { AgentAutonomousStatus } from "../src/core/autonomous.js";
import type { GoalState } from "../src/core/goals.js";
import type { KernelChildProcess } from "../src/core/kernel/shared.js";
import { QueueTaskRunner } from "../src/core/queue/task-runner.js";
import { type HarnessEntry, type HarnessState, saveHarnessState } from "../src/core/refinement/refinement.js";
import type { QueueTaskSandbox } from "../src/core/sandbox/task-sandbox.js";

const PROVIDER = "faux-subagents";

/** A kernel that speaks the REPL protocol and, for a cell `# spawn <prompt>`, asks the host for `rlm.run`. */
const SPAWNING_KERNEL = `
const readline = require("node:readline");
const emit = (event) => process.stdout.write(JSON.stringify(event) + "\\n");
emit({ event: "ready", protocol: 3, python: "fake" });
const cells = new Map();
let requests = 0;
const input = readline.createInterface({ input: process.stdin });
input.on("line", (line) => {
	const request = JSON.parse(line);
	if (request.type === "host_reply") {
		const cell = cells.get(request.id);
		cells.delete(request.id);
		emit({ event: "stdout", id: cell, text: JSON.stringify(request.data) + "\\n" });
		emit({ event: "done", id: cell, status: "ok" });
		return;
	}
	if (request.type === "execute") {
		const spawn = /^# spawn (.+)$/mu.exec(String(request.code));
		if (spawn) {
			const id = "host-" + ++requests;
			cells.set(id, request.id);
			emit({ event: "host_request", id, data: { type: "rlm.run", prompt: spawn[1], kwargs: {} } });
			return;
		}
		emit({ event: "done", id: request.id, status: "ok" });
		return;
	}
	if (request.type === "restore") {
		emit({ event: "done", id: request.id, status: "ok", restored: [], failed: [] });
		return;
	}
	if (request.type === "snapshot") {
		emit({ event: "done", id: request.id, status: "ok", saved: [], skipped: [], bytes: 0 });
		return;
	}
	if (request.type === "list_names") {
		emit({ event: "done", id: request.id, status: "ok", names: [] });
		return;
	}
	if (request.type === "shutdown") {
		if (request.id) emit({ event: "done", id: request.id, status: "ok" });
		process.exit(0);
	}
});
input.on("close", () => process.exit(0));
`;

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function lessons(id: string, content: string): HarnessState {
	const entry: HarnessEntry = {
		id,
		kind: "memory",
		title: `Lesson ${id}`,
		content,
		path: "general",
		scope: "global",
		reference: {},
		arguments: {},
		metadata: {},
		source: "refine",
		created_at: "2026-10-01T09:00:00.000Z",
		updated_at: "2026-10-02T09:00:00.000Z",
		version: 1,
	};
	return { schema: 1, entries: { prompt: {}, memory: { [id]: entry }, skill: {}, subagent: {} }, refinements: [] };
}

/** A sandbox whose kernels run here, recording each kernel's environment. */
class StandInSandbox implements QueueTaskSandbox {
	readonly id = "sbx-subagents";
	readonly workspaceDir = "/home/user/repo";
	readonly launches: Array<Record<string, string>> = [];
	readonly kernel;
	readonly runGate = async () => ({ status: 0, signal: null, stdout: "", stderr: "", outputTruncated: false });

	constructor(worktree: string, kernelScript: string, home: string) {
		this.kernel = {
			python: "/home/user/.relay-kernel/venv/bin/python",
			launch: (spec: { env: Record<string, string> }): KernelChildProcess => {
				this.launches.push(spec.env);
				return spawn(process.execPath, [kernelScript], {
					cwd: worktree,
					env: { PATH: process.env.PATH ?? "", HOME: home },
					stdio: ["pipe", "pipe", "pipe"],
				});
			},
		};
	}

	async syncWorkspace(): Promise<void> {}

	async close(): Promise<{ seconds: number; usd: number; synced: boolean }> {
		return { seconds: 60, usd: 0.001, synced: true };
	}
}

function userTexts(context: Context): string[] {
	return context.messages
		.filter((message) => message.role === "user")
		.map((message) =>
			typeof message.content === "string"
				? message.content
				: message.content.map((part) => ("text" in part ? part.text : "")).join(""),
		);
}

interface SessionView {
	autonomous: AgentAutonomousStatus;
	goal: GoalState;
	model: string;
	rlmDepth: number;
	serviceTier: AgentSession["serviceTier"];
	/** The queue task its lessons record and its learning spends against (D-90). */
	learningTask?: string;
}

function view(session: AgentSession): SessionView {
	return {
		autonomous: session.getAutonomousStatus(),
		goal: session.goalState,
		model: `${session.model?.provider}/${session.model?.id}`,
		rlmDepth: session.rlmDepth,
		serviceTier: session.serviceTier,
		learningTask: (session as unknown as { _learningContext?: { task?: { id: string } } })._learningContext?.task?.id,
	};
}

describe("a queue task's subagents", () => {
	let root: string;
	let repo: string;
	let worktree: string;
	let agentDir: string;
	let stateDir: string;
	let kernelScript: string;
	let faux: FauxProviderRegistration;
	let store: QueueStore;
	let previousAgentDir: string | undefined;

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "queue-subagents-"));
		repo = join(root, "repo");
		agentDir = join(root, "agent");
		stateDir = join(root, "state");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "README.md");
		git(repo, "commit", "-q", "-m", "base");
		worktree = join(root, "worktrees", "t0001");
		git(repo, "worktree", "add", "-q", "-b", "relay/t0001", worktree, "main");
		kernelScript = join(root, "spawning-kernel.cjs");
		writeFileSync(kernelScript, SPAWNING_KERNEL);

		faux = registerFauxProvider({ provider: PROVIDER, models: [{ id: "worker" }, { id: "other" }] });
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					[PROVIDER]: {
						baseUrl: faux.getModel().baseUrl,
						api: faux.api,
						apiKey: "faux-key",
						models: [{ id: "worker" }, { id: "other" }],
					},
				},
			}),
		);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
		// The sessions read the learning store from the agent folder, as a queue run's do. Today's store holds a lesson the
		// task did not start with.
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
		saveHarnessState(join(agentDir, "harness"), lessons("today", "LESSON-TODAY learned after the task started."));
		store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		faux.unregister();
		rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 });
	});

	it("work with autonomous mode off and no task gates or goal, on the task's model, lessons and sandbox", async () => {
		// Each subagent the attempt makes, with the session that made it.
		const spawned: Array<{ parent: AgentSession; child: AgentSession }> = [];
		const createSubagent = AgentSessionRuntime.prototype.createRlmSubagentRuntime;
		vi.spyOn(AgentSessionRuntime.prototype, "createRlmSubagentRuntime").mockImplementation(async function (
			this: AgentSessionRuntime,
			options,
		) {
			const runtime = await createSubagent.call(this, options);
			spawned.push({ parent: this.session, child: runtime.session });
			return runtime;
		});

		const childCalls: Array<{ model: string; systemPrompt: string }> = [];
		let seen: { parent: SessionView; child: SessionView } | undefined;
		let grandchild: string | undefined;
		let childDone: () => void = () => {};
		const childFinished = new Promise<void>((resolve) => {
			childDone = resolve;
		});
		// The attempt's agent hands the work to a subagent and waits for it; the subagent runs one cell and reports.
		const respond: FauxResponseFactory = async (context, _options, _state, model) => {
			const turn = context.messages.filter((message) => message.role === "assistant").length;
			if (!userTexts(context)[0]?.includes("CHILD-TASK")) {
				if (turn === 0) {
					return fauxAssistantMessage(
						[fauxToolCall("ipython", { code: "# spawn CHILD-TASK look at README.md" })],
						{
							stopReason: "toolUse",
						},
					);
				}
				await Promise.race([childFinished, new Promise((resolve) => setTimeout(resolve, 10_000))]);
				return fauxAssistantMessage("The subagent reported. Done.");
			}
			childCalls.push({ model: `${model.provider}/${model.id}`, systemPrompt: context.systemPrompt ?? "" });
			const { parent, child } = spawned[0]!;
			if (turn === 0) {
				seen = { parent: view(parent), child: view(child) };
				return fauxAssistantMessage([fauxToolCall("ipython", { code: "# read README.md" })], {
					stopReason: "toolUse",
				});
			}
			grandchild = await child.runRlmChild("CHILD-TASK on another model", { model: `${PROVIDER}/other` }).then(
				() => "spawned",
				(error: unknown) => (error instanceof Error ? error.message : String(error)),
			);
			childDone();
			return fauxAssistantMessage("README.md says base.");
		};
		faux.setResponses(Array.from({ length: 20 }, () => respond));

		const sandbox = new StandInSandbox(worktree, kernelScript, root);
		const runner = new QueueTaskRunner({
			agentDir,
			sessionDir: join(stateDir, "sessions"),
			// The runner's default model; the routed task runs on its route's.
			model: `${PROVIDER}/other`,
			limits: { gateRetries: 1 },
			detectStuck: false,
			requestCheck: false,
			taskSandbox: async () => sandbox,
			release: {
				lessonsFor: () => lessons("pinned", "LESSON-PINNED from when the task started."),
				modelFor: (_task, model) => model,
			},
		});
		const route: TaskRoute = {
			tier: "strong",
			row: "unprofiled",
			reviewAtDone: false,
			model: `${PROVIDER}/worker`,
			decider: `${PROVIDER}/other`,
			policyVersion: "abc123def456",
			routedAt: 1,
		};
		const { task } = await store.addTask({
			title: "Delegate a look",
			brief: "Have a subagent read README.md.",
			budgets: { turns: 2 },
		});

		const result = await runner.run({
			task: { ...task, route },
			cwd: worktree,
			attempt: 1,
			gates: ["npm test"],
			base: "main",
			signal: new AbortController().signal,
		});

		expect(result.error).toBeUndefined();
		expect(spawned).toHaveLength(1);
		expect(seen).toBeDefined();
		const { parent, child } = seen!;
		// The attempt's session is the task: autonomous, with its gates and its goal.
		expect(parent.autonomous.enabled).toBe(true);
		expect(parent.autonomous.gates.commands).toEqual(["npm test"]);
		expect(parent.goal).toMatchObject({ status: "active", objective: "Have a subagent read README.md." });
		// Its subagent is a helper: no autonomous mode, no gates of the task's, no goal.
		expect(child.rlmDepth).toBe(1);
		expect(child.autonomous.enabled).toBe(false);
		expect(child.autonomous.gates.commands).toEqual([]);
		expect(child.goal.status).toBe("idle");
		expect(child.goal.objective).toBeUndefined();
		// The task's model, held fixed for the subagent too (D-46).
		expect(child.model).toBe(`${PROVIDER}/worker`);
		expect(childCalls.map((call) => call.model)).toEqual([`${PROVIDER}/worker`, `${PROVIDER}/worker`]);
		expect(grandchild).toBe(
			`This session's model is fixed at ${PROVIDER}/worker, and its subagents use it too. Leave out the model, or pass that one.`,
		);
		expect(child.serviceTier).toBe("default");
		expect(child.learningTask).toBe(task.id);
		// The lessons the task started with, not today's (D-88).
		for (const call of childCalls) {
			expect(call.systemPrompt).toContain("LESSON-PINNED from when the task started.");
			expect(call.systemPrompt).not.toContain("LESSON-TODAY");
		}
		// The subagent's kernel runs in the attempt's sandbox, beside its parent's (D-89).
		expect(sandbox.launches.map((env) => env.RLM_DEPTH)).toEqual(["0", "1"]);
	});
});
