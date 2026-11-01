/**
 * D-98: the arm runner. Every arm in a worktree of its own at the task's base, at once: Relay's worker (a scripted
 * runner, and the real queue runner on the faux provider), the person's Claude Code and Codex (fake CLIs on a PATH of
 * the test's own, `fixtures/fake-harnesses.ts`), and Claude Code and Codex in E2B under the model proxy, against the
 * fake E2B (`fixtures/fake-e2b.ts`) with a stand-in provider. Nothing here reaches a model, E2B or GitHub.
 */

import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
	type FauxProviderRegistration,
	fauxAssistantMessage,
	fauxToolCall,
	registerFauxProvider,
	Type,
} from "@relay/ai";
import { QueueStore, type RunRequest, type RunResult, type Task, type TaskRunner } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolDefinition } from "../src/core/extensions/types.js";
import { type CliArmOptions, cliArmDriver } from "../src/core/meta/arms/cli-arm.js";
import { ArmSteering } from "../src/core/meta/arms/control.js";
import { CLAUDE_CODE, CODEX, codexConfiguredModel, harnessModel } from "../src/core/meta/arms/harnesses.js";
import { budgetRefusal, ModelProxyHost, UsageMeter } from "../src/core/meta/arms/model-proxy.js";
import { pricedModel, usageCostUsd } from "../src/core/meta/arms/pricing.js";
import { armTask, RelayArmDriver } from "../src/core/meta/arms/relay-arm.js";
import { ArmResumeStore } from "../src/core/meta/arms/resume.js";
import { armPrompt, createRunArms } from "../src/core/meta/arms/run-arms.js";
import { claudeSandboxSettings } from "../src/core/meta/arms/sandbox.js";
import { stepsFromClaudeStream, stepsFromCodexEvents, stepsFromRelaySession } from "../src/core/meta/arms/steps.js";
import {
	ARM_NOTES_FILE,
	PLAN_FIRST_INSTRUCTIONS,
	REPRODUCE_FIRST_INSTRUCTIONS,
} from "../src/core/meta/arms/strategy.js";
import { applyAttempt, armBaseCommit, attemptCommit } from "../src/core/meta/arms/worktrees.js";
import type { ArmSpec, MetaTask, RoutePlan, TaskProfile } from "../src/core/meta/types.js";
import { QueueTaskRunner } from "../src/core/queue/task-runner.js";
import { E2BApi } from "../src/core/sandbox/e2b-api.js";
import { E2BTasks } from "../src/core/sandbox/e2b-tasks.js";
import type { FetchLike } from "../src/core/sandbox/envd.js";
import { FAKE_E2B_API, FAKE_E2B_KEY, FakeE2BCloud, removeFakeCloud } from "./fixtures/fake-e2b.js";
import { installFakeHarnesses } from "./fixtures/fake-harnesses.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

const PROFILE: TaskProfile = {
	kind: "other",
	difficulty: "medium",
	runnable: { ok: true, checks: ["test -f claude.txt"] },
	reason: "a test",
};

function arm(id: string, harness: ArmSpec["harness"], extra: Partial<ArmSpec> = {}): ArmSpec {
	return { id, harness, model: "default", strategy: "direct", budgetUsd: 1, where: "local", ...extra };
}

function plan(arms: ArmSpec[]): RoutePlan {
	return { arms, budgetUsd: arms.reduce((sum, each) => sum + each.budgetUsd, 0), reason: "a test" };
}

/** Relay's worker, scripted: it writes relay.txt and a session with one tool call, and says what it spent. */
class ScriptedRelay implements TaskRunner {
	readonly requests: RunRequest[] = [];
	constructor(
		private readonly sessionDir: string,
		private readonly result: RunResult = {},
	) {}

	async run(request: RunRequest): Promise<RunResult> {
		this.requests.push(request);
		writeFileSync(join(request.cwd, "relay.txt"), "from relay\n");
		mkdirSync(this.sessionDir, { recursive: true });
		const file = join(this.sessionDir, `${request.task.id}-${this.requests.length}.jsonl`);
		const lines = [
			{ type: "session", id: "s1" },
			{
				type: "message",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "I will write relay.txt, which will be wonderful." },
						{
							type: "toolCall",
							id: "c1",
							name: "bash",
							arguments: { command: "printf 'from relay\\n' > relay.txt" },
						},
					],
				},
			},
			{
				type: "message",
				message: { role: "toolResult", toolCallId: "c1", content: [{ type: "text", text: "(no output)" }] },
			},
		];
		writeFileSync(file, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
		request.onCost?.(0.1);
		return { sessionFile: file, ...this.result };
	}
}

describe("an arm's steps, read from each harness's record (D-98)", () => {
	it("keeps the calls and what came back, and drops what the harness said about its work", () => {
		const relay = stepsFromRelaySession(
			[
				JSON.stringify({
					type: "message",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "hmm" },
							{
								type: "toolCall",
								id: "a",
								name: "edit",
								arguments: { path: "x.ts", oldText: "1", newText: "2" },
							},
						],
					},
				}),
				"not json",
				JSON.stringify({ type: "message", message: { role: "toolResult", toolCallId: "a", content: "ok" } }),
			].join("\n"),
		);
		expect(relay).toEqual([{ call: "edit x.ts:\n- 1\n+ 2", output: "ok" }]);

		const claude = stepsFromClaudeStream(
			[
				JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Great work!" }] } }),
				JSON.stringify({
					type: "assistant",
					message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "npm test" } }] },
				}),
				JSON.stringify({
					type: "user",
					message: {
						content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: "3 passed" }] }],
					},
				}),
				JSON.stringify({ type: "result", result: "All tests pass, the change is perfect." }),
			].join("\n"),
		);
		expect(claude).toEqual([{ call: "Bash: npm test", output: "3 passed" }]);

		const codex = stepsFromCodexEvents(
			[
				JSON.stringify({ type: "item.started", item: { type: "command_execution", command: "ls" } }),
				JSON.stringify({
					type: "item.completed",
					item: { type: "command_execution", command: "ls", aggregated_output: "a\n", exit_code: 0 },
				}),
				JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "Done, flawlessly." } }),
				JSON.stringify({ type: "item.completed", item: { type: "reasoning", text: "thinking" } }),
				JSON.stringify({
					type: "item.completed",
					item: { type: "file_change", changes: [{ path: "a.ts", kind: "update" }], status: "completed" },
				}),
				JSON.stringify({
					type: "item.completed",
					item: {
						type: "mcp_tool_call",
						server: "docs",
						tool: "search",
						arguments: { q: "x" },
						error: { message: "nope" },
					},
				}),
				JSON.stringify({ type: "item.completed", item: { type: "web_search", query: "vitest" } }),
			].join("\n"),
		);
		expect(codex).toEqual([
			{ call: "shell: ls", output: "a\n\n(exit 0)" },
			{ call: "edit: update a.ts", output: "completed" },
			{ call: 'docs.search {"q":"x"}', output: "nope" },
			{ call: "web_search: vitest" },
		]);
		const all = JSON.stringify([relay, claude, codex]);
		for (const prose of ["Great work", "perfect", "flawlessly", "hmm", "thinking"]) {
			expect(all).not.toContain(prose);
		}
	});

	it("prices tokens at Relay's prices, and an unknown model at its provider's dearest", () => {
		const usage = { input: 1_000_000, output: 100_000, cacheRead: 0, cacheWrite: 0 };
		expect(usageCostUsd("anthropic", "claude-sonnet-5-5", usage)).toBeCloseTo(2 + 1, 6);
		expect(usageCostUsd("anthropic", "anthropic/claude-sonnet-5-5", usage)).toBeCloseTo(3, 6);
		const dearest = pricedModel("openai", "not-a-model");
		expect(dearest).toBeDefined();
		expect(usageCostUsd("openai", "not-a-model", usage)).toBeGreaterThanOrEqual(
			usageCostUsd("openai", "gpt-5.6-sol", usage),
		);
		expect(harnessModel("default")).toBeUndefined();
		expect(harnessModel("anthropic/claude-opus-5-5")).toBe("claude-opus-5-5");
	});

	it("meters a streamed answer and a JSON one, as the proxy reads them", () => {
		const encode = (text: string) => new TextEncoder().encode(text);
		const streamed = new UsageMeter("anthropic", "claude-sonnet-5-5");
		streamed.contentType = "text/event-stream";
		const events = [
			`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { model: "claude-sonnet-5-5", usage: { input_tokens: 1000, output_tokens: 1 } } })}\n\n`,
			`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", usage: { output_tokens: 500 } })}\n\n`,
		].join("");
		// The answer comes in pieces that split an event in two.
		const cut = events.indexOf('output_tokens":500') + 5;
		streamed.add(encode(events.slice(0, cut)));
		streamed.add(encode(events.slice(cut)));
		expect(streamed.costUsd()).toBeCloseTo((1000 * 2 + 500 * 10) / 1e6, 9);
		const json = new UsageMeter("openai", "gpt-5.6-sol");
		json.contentType = "application/json";
		json.add(
			encode(
				JSON.stringify({
					usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 400 }, output_tokens: 10 },
				}),
			),
		);
		expect(json.costUsd()).toBeCloseTo(
			usageCostUsd("openai", "gpt-5.6-sol", { input: 600, output: 10, cacheRead: 400, cacheWrite: 0 }),
			9,
		);
		expect(JSON.parse(budgetRefusal("anthropic", 2)).error.message).toBe(
			"Relay stopped this attempt: it has spent its budget of $2.00 on model calls",
		);
	});

	it("lets a person lower an arm's budget in E2B while it works: the proxy refuses the next call and stops it", () => {
		let stopped = 0;
		const host = new ModelProxyHost({
			upstream: { provider: "anthropic", baseUrl: "https://api.anthropic.com", headers: {} },
			budgetUsd: 5,
			onLine: () => {},
			onOverBudget: () => {
				stopped++;
			},
		});
		host.setBudget(1);
		expect(stopped).toBe(0);
		host.setBudget(0);
		expect(stopped).toBe(1);
	});

	it("reads the model the person's Codex uses by default from its config", () => {
		const home = mkdtempSync(join(tmpdir(), "codex-home-"));
		try {
			mkdirSync(join(home, ".codex"));
			writeFileSync(join(home, ".codex", "config.toml"), 'model = "gpt-5.6-sol"\n\n[profiles.x]\nmodel = "other"\n');
			expect(codexConfiguredModel({ HOME: home })).toBe("gpt-5.6-sol");
			expect(codexConfiguredModel({ HOME: join(home, "none") })).toBeUndefined();
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
});

describe("arms on this machine (D-98)", () => {
	let root: string;
	let repo: string;
	let worktree: string;
	let home: string;
	let bin: string;
	let store: QueueStore;
	let queueTask: Task;
	let task: MetaTask;

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "meta-arms-")));
		repo = join(root, "repo");
		home = join(root, "home");
		bin = join(root, "bin");
		mkdirSync(home, { recursive: true });
		installFakeHarnesses(bin);
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		writeFileSync(join(repo, ".gitignore"), ".prepared\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "base");
		worktree = join(root, "queue", "worktrees", "t0001");
		git(repo, "worktree", "add", "-q", "-b", "relay/t0001", worktree, "main");
		store = await QueueStore.init(join(root, "state"), {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		queueTask = (await store.addTask({ title: "Write the files", brief: "Write the files", budgets: { turns: 3 } }))
			.task;
		// Uncommitted work an earlier run left: every arm starts from it.
		writeFileSync(join(worktree, "carried.txt"), "carried\n");
		task = {
			id: queueTask.id,
			repoDir: repo,
			projectKey: "local/repo",
			request: "Write the files",
			baseCommit: await armBaseCommit(worktree),
			budgetUsd: 3,
		};
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	/** The person's environment, with the fake CLIs first on PATH. */
	function personEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
		return {
			PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
			HOME: home,
			...extra,
		};
	}

	function request(signal = new AbortController().signal): RunRequest {
		return { task: queueTask, cwd: worktree, attempt: 1, gates: ["test -f claude.txt"], base: "main", signal };
	}

	function runArmsWith(env: NodeJS.ProcessEnv, relay?: TaskRunner, extra: Partial<CliArmOptions> = {}) {
		const prepared: string[] = [];
		const runArms = createRunArms({
			dir: join(root, "queue", "meta", "arms"),
			drivers: {
				...(relay ? { relay: new RelayArmDriver({ request: request(), runnerFor: () => relay }) } : {}),
				// E8: the fakes read what to do from FAKE_* variables, which the person's allow-list lets through.
				"claude-code": cliArmDriver({ harness: CLAUDE_CODE, env, allowEnv: ["FAKE_*"], ...extra }),
				codex: cliArmDriver({ harness: CODEX, env, allowEnv: ["FAKE_*"], ...extra }),
			},
			prepare: async (dir) => {
				prepared.push(dir);
				writeFileSync(join(dir, ".prepared"), "yes\n");
				return undefined;
			},
		});
		return { runArms, prepared };
	}

	it("works every arm at once, each in its own copy at the base, and reads its change, steps, cost and ending", async () => {
		const relay = new ScriptedRelay(join(root, "sessions"));
		const { runArms, prepared } = runArmsWith(personEnv(), relay);
		const attempts = await runArms(
			task,
			PROFILE,
			plan([arm("a1", "relay"), arm("a2", "claude-code"), arm("a3", "codex", { model: "openai/gpt-5.6-sol" })]),
		);
		expect(attempts.map((attempt) => [attempt.arm.id, attempt.ending, attempt.error])).toEqual([
			["a1", "finished", undefined],
			["a2", "finished", undefined],
			["a3", "finished", undefined],
		]);
		const [a1, a2, a3] = attempts;
		if (!a1 || !a2 || !a3) throw new Error("three attempts");
		// Its own worktree each, at the base: the carried work is in every copy and in no change.
		expect(new Set(attempts.map((attempt) => attempt.worktree)).size).toBe(3);
		expect(prepared.sort()).toEqual(attempts.map((attempt) => attempt.worktree).sort());
		for (const attempt of attempts) {
			expect(readFileSync(join(attempt.worktree, "carried.txt"), "utf8")).toBe("carried\n");
			expect(attempt.diff).not.toContain("carried.txt");
			expect(attempt.diff).not.toContain(".prepared");
			expect(attempt.baseCommit).toBe(task.baseCommit);
		}
		expect(a1.diff).toContain("+++ b/relay.txt");
		expect(a1.diff).not.toContain("claude.txt");
		expect(a2.diff).toContain("+++ b/claude.txt");
		expect(a2.diff).not.toContain("codex.txt");
		expect(a3.diff).toContain("+++ b/codex.txt");
		// The task's own worktree is untouched.
		expect(existsSync(join(worktree, "claude.txt"))).toBe(false);

		expect(a1.steps).toEqual([{ call: "bash: printf 'from relay\\n' > relay.txt", output: "(no output)" }]);
		expect(a2.steps).toEqual([
			{ call: "Write claude.txt (12 characters):\nfrom claude\n", output: "File created successfully" },
		]);
		expect(a3.steps).toEqual([
			{ call: "shell: bash -lc ls", output: "README.md\n\n(exit 0)" },
			{ call: "edit: add codex.txt", output: "completed" },
		]);
		expect(a1.costUsd).toBeCloseTo(0.1, 9);
		expect(a2.costUsd).toBeCloseTo(0.25, 9);
		expect(a3.costUsd).toBeCloseTo(
			usageCostUsd("openai", "gpt-5.6-sol", { input: 800, output: 300, cacheRead: 200, cacheWrite: 0 }),
			9,
		);

		// Relay's worker worked its own copy of the task, with the arm's budget and no session of the task's.
		expect(relay.requests[0]?.cwd).toBe(a1.worktree);
		expect(relay.requests[0]?.task.budgets.usd).toBe(1);
		expect(relay.requests[0]?.task.sessionFile).toBeUndefined();
		// Claude Code: unattended in its worktree, edits accepted there, commands allowed, held to its budget.
		const claudeCall = JSON.parse(readFileSync(join(home, "claude-call.json"), "utf8")) as {
			args: string[];
			cwd: string;
		};
		expect(claudeCall.cwd).toBe(a2.worktree);
		expect(claudeCall.args.slice(0, 1)).toEqual(["-p"]);
		expect(claudeCall.args[1]).toMatch(/^Here is a task for this repository\.\n\nWrite the files\n/u);
		expect(claudeCall.args[1]).toContain(`in a copy of the repository at ${a2.worktree}`);
		expect(claudeCall.args[1]).toContain("`test -f claude.txt`");
		expect(claudeCall.args.slice(2)).toEqual([
			"--output-format",
			"stream-json",
			"--verbose",
			"--permission-mode",
			"acceptEdits",
			"--allowedTools",
			"Bash",
			"--disallowedTools",
			"WebFetch",
			"WebSearch",
			"--settings",
			JSON.stringify(claudeSandboxSettings()),
			"--no-session-persistence",
			"--max-budget-usd",
			"1.00",
		]);
		// Codex: in its worktree, writing only there, with no network (E8: the person's meta.armNetwork turns it on).
		const codexCall = JSON.parse(readFileSync(join(home, "codex-call.json"), "utf8")) as { args: string[] };
		expect(codexCall.args.slice(0, -1)).toEqual([
			"exec",
			"--json",
			"--cd",
			a3.worktree,
			"--sandbox",
			"workspace-write",
			"-c",
			"sandbox_workspace_write.network_access=false",
			"-c",
			'web_search="disabled"',
			"--ephemeral",
			"-m",
			"gpt-5.6-sol",
		]);
	});

	it("ends an arm failed, in plain words, when its harness is not installed or its person is not signed in", async () => {
		const bare = { PATH: `${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`, HOME: home };
		const missing = await runArmsWith(bare).runArms(
			task,
			PROFILE,
			plan([arm("a1", "claude-code"), arm("a2", "codex")]),
		);
		expect(missing.map((attempt) => [attempt.ending, attempt.error])).toEqual([
			["failed", "Claude Code is not installed on this machine: no `claude` command was found"],
			["failed", "Codex is not installed on this machine: no `codex` command was found"],
		]);
		const signedOut = await runArmsWith(personEnv({ FAKE_CLAUDE_LOGGED_IN: "0", FAKE_CODEX_LOGGED_IN: "0" })).runArms(
			task,
			PROFILE,
			plan([arm("a1", "claude-code"), arm("a2", "codex")]),
		);
		expect(signedOut.map((attempt) => [attempt.ending, attempt.error])).toEqual([
			["failed", "Claude Code is installed but not signed in on this machine: run `claude auth login`"],
			["failed", "Codex is installed but not signed in on this machine: run `codex login`"],
		]);
		for (const attempt of [...missing, ...signedOut]) {
			expect(attempt.diff).toBe("");
			expect(attempt.costUsd).toBe(0);
		}
		// A harness this run has no driver for.
		const none = await createRunArms({ dir: join(root, "none"), drivers: {} })(
			task,
			PROFILE,
			plan([arm("a1", "codex")]),
		);
		expect(none[0]?.error).toBe("Codex arms cannot run in this queue run");
	});

	// Decision 20 (1 Nov 2026): the model /model set for an agent is what a "default" arm of it runs on; an arm that names
	// its model keeps it.
	it("runs a default arm on the model /model set for its agent, and an arm that names one on that", async () => {
		const seen: Array<string | undefined> = [];
		const original = CLAUDE_CODE.args;
		CLAUDE_CODE.args = (run) => {
			seen.push(run.model);
			return original(run);
		};
		try {
			const { runArms } = runArmsWith(personEnv(), undefined, { defaultModel: "opus" });
			await runArms(task, PROFILE, plan([arm("a1", "claude-code")]));
			await runArms(task, PROFILE, plan([arm("a1", "claude-code", { model: "anthropic/claude-sonnet-5-5" })]));
			const { runArms: unset } = runArmsWith(personEnv());
			await unset(task, PROFILE, plan([arm("a1", "claude-code")]));
		} finally {
			CLAUDE_CODE.args = original;
		}
		expect(seen).toEqual(["opus", "claude-sonnet-5-5", undefined]);
	});

	it("says what the harness said when it fails", async () => {
		const attempts = await runArmsWith(personEnv({ FAKE_CLAUDE_MODE: "fail", FAKE_CODEX_MODE: "fail" })).runArms(
			task,
			PROFILE,
			plan([arm("a1", "claude-code"), arm("a2", "codex")]),
		);
		expect(attempts.map((attempt) => [attempt.ending, attempt.error])).toEqual([
			["failed", "Claude Code said: Invalid API key · Please run /login"],
			["failed", "Codex said: unexpected status 401 Unauthorized"],
		]);
	});

	it("stops an arm at its budget, and every arm when the task is stopped", async () => {
		const started = Date.now();
		const [spent] = await runArmsWith(personEnv({ FAKE_CLAUDE_MODE: "spend" })).runArms(
			task,
			PROFILE,
			plan([arm("a1", "claude-code", { budgetUsd: 0.05 })]),
		);
		expect(spent?.ending).toBe("stopped-at-budget");
		expect(spent?.costUsd).toBeGreaterThanOrEqual(0.05);
		expect(Date.now() - started).toBeLessThan(15_000);

		const controller = new AbortController();
		setTimeout(() => controller.abort(), 300);
		const [stopped] = await runArmsWith(personEnv({ FAKE_CLAUDE_MODE: "hang" })).runArms(
			task,
			PROFILE,
			plan([arm("a1", "claude-code")]),
			controller.signal,
		);
		expect(stopped?.ending).toBe("timed-out");
	});

	it("brings an arm's change, new and deleted files included, into the task's worktree as one patch", async () => {
		const arms = join(root, "queue", "meta", "arms");
		const [attempt] = await createRunArms({
			dir: arms,
			drivers: {
				relay: {
					run: async ({ worktree: dir }) => {
						writeFileSync(join(dir, "new.bin"), Buffer.from([0, 1, 2, 255]));
						rmSync(join(dir, "README.md"));
						writeFileSync(join(dir, "carried.txt"), "carried, and changed\n");
						// An arm that plans first writes its plan in its own notes, which are not part of its change.
						mkdirSync(join(dir, ".relay"), { recursive: true });
						writeFileSync(join(dir, ARM_NOTES_FILE), "1. change carried.txt\n");
						return { steps: [], costUsd: 0, ending: "finished" };
					},
				},
			},
		})(task, PROFILE, plan([arm("a1", "relay")]));
		if (!attempt) throw new Error("one attempt");
		expect(attempt.diff).not.toContain(ARM_NOTES_FILE);
		expect(attempt.diff).toContain("carried.txt");
		const commit = await attemptCommit(attempt.worktree, task.baseCommit, "test");
		await applyAttempt(worktree, task.baseCommit, commit);
		expect(existsSync(join(worktree, ARM_NOTES_FILE))).toBe(false);
		expect([...readFileSync(join(worktree, "new.bin"))]).toEqual([0, 1, 2, 255]);
		expect(existsSync(join(worktree, "README.md"))).toBe(false);
		expect(readFileSync(join(worktree, "carried.txt"), "utf8")).toBe("carried, and changed\n");
		// HEAD and the index of the task's worktree are as they were: the supervisor commits the change.
		expect(git(worktree, "rev-parse", "HEAD")).toBe(git(repo, "rev-parse", "main"));
	});

	it("gives Relay's arm its own copy of the task, with its budget, model and strategy", () => {
		const routed: Task = {
			...queueTask,
			sessionFile: "/x/session.jsonl",
			budgets: { turns: 4, usd: 2 },
			route: {
				tier: "fast",
				row: "r",
				reviewAtDone: false,
				model: "faux/fast",
				decider: "faux/decider",
				policyVersion: "v",
				routedAt: 1,
			},
		};
		const copy = armTask(
			routed,
			arm("a2", "relay", { budgetUsd: 0.5, model: "anthropic/claude-opus-5-5", strategy: "reproduce-first" }),
		);
		expect(copy.sessionFile).toBeUndefined();
		expect(copy.budgets).toEqual({ turns: 4, usd: 0.5 });
		expect(copy.route?.model).toBe("anthropic/claude-opus-5-5");
		expect(copy.brief).toBe(`${routed.brief}\n\n${REPRODUCE_FIRST_INSTRUCTIONS}`);
		expect(REPRODUCE_FIRST_INSTRUCTIONS).toMatch(/fail.*confirm.*Leave the test in your change/su);
		expect(PLAN_FIRST_INSTRUCTIONS).toContain(ARM_NOTES_FILE);
		expect(routed.sessionFile).toBe("/x/session.jsonl");
		expect(routed.route?.model).toBe("faux/fast");
		// The same words reach Claude Code and Codex in their prompt.
		expect(armPrompt(task, PROFILE, arm("a1", "codex", { strategy: "plan-first" }), "/w")).toContain(
			PLAN_FIRST_INSTRUCTIONS,
		);
		expect(armPrompt(task, PROFILE, arm("a1", "claude-code", { strategy: "reproduce-first" }), "/w")).toContain(
			REPRODUCE_FIRST_INSTRUCTIONS,
		);
		expect(armPrompt(task, PROFILE, arm("a1", "codex"), "/w")).not.toContain("Work test first");
	});

	it("keeps an arm that finished for a later run of the attempt, and starts only the one that had not", async () => {
		const dir = join(root, "queue", "meta", "arms");
		const relay = new ScriptedRelay(join(root, "sessions"));
		const controller = new AbortController();
		// The run stops once Relay's arm has finished and been kept, while Claude Code is still working.
		const stopping = setInterval(() => {
			if (existsSync(join(dir, task.id, "a1.json")) && existsSync(join(home, "claude-call.json"))) {
				controller.abort();
			}
		}, 20);
		const first = await createRunArms({
			dir,
			drivers: {
				relay: new RelayArmDriver({ request: request(), runnerFor: () => relay }),
				"claude-code": cliArmDriver({
					harness: CLAUDE_CODE,
					env: personEnv({ FAKE_CLAUDE_MODE: "hang" }),
					allowEnv: ["FAKE_*"],
				}),
			},
			resume: new ArmResumeStore(dir, 1),
		})(task, PROFILE, plan([arm("a1", "relay"), arm("a2", "claude-code")]), controller.signal);
		clearInterval(stopping);
		expect(first.map((attempt) => attempt.ending)).toEqual(["finished", "timed-out"]);
		expect(existsSync(`${first[0]?.worktree}.json`)).toBe(true);
		expect(existsSync(`${first[1]?.worktree}.json`)).toBe(false);

		// The next run of the same attempt: Relay's arm is not worked again, Claude Code's is.
		const again = new ScriptedRelay(join(root, "sessions"));
		const resume = new ArmResumeStore(dir, 1);
		const relayDriver = new RelayArmDriver({ request: request(), runnerFor: () => again });
		const lines: string[] = [];
		const second = await createRunArms({
			dir,
			drivers: { relay: relayDriver, "claude-code": cliArmDriver({ harness: CLAUDE_CODE, env: personEnv() }) },
			resume,
			log: (line) => lines.push(line),
		})(task, PROFILE, plan([arm("a1", "relay"), arm("a2", "claude-code")]));
		expect(again.requests).toHaveLength(0);
		expect([...resume.reused]).toEqual(["a1"]);
		expect(second.map((attempt) => [attempt.arm.id, attempt.ending])).toEqual([
			["a1", "finished"],
			["a2", "finished"],
		]);
		expect(second[0]?.diff).toBe(first[0]?.diff);
		expect(second[0]?.costUsd).toBeCloseTo(0.1, 9);
		expect(second[1]?.diff).toContain("+++ b/claude.txt");
		// Its session goes on with it, for its repair try.
		expect(relayDriver.results.get("a1")?.sessionFile).toBe(join(root, "sessions", `${queueTask.id}-1.jsonl`));
		expect(lines).toContain(
			`${task.id} arm a1 (Relay, its own model) finished in an earlier run of this attempt, so what it left is used again`,
		);

		// Not for another attempt of the task, another base or another arm.
		const workedAgain = async (store: ArmResumeStore, metaTask: MetaTask, spec: ArmSpec) => {
			const runner = new ScriptedRelay(join(root, "sessions-other"));
			await createRunArms({
				dir,
				drivers: { relay: new RelayArmDriver({ request: request(), runnerFor: () => runner }) },
				resume: store,
			})(metaTask, PROFILE, plan([spec]));
			return runner.requests.length;
		};
		expect(await workedAgain(new ArmResumeStore(dir, 2), task, arm("a1", "relay"))).toBe(1);
		// The second try saved a1 again for attempt 2; attempt 1's record is gone with it.
		writeFileSync(join(worktree, "carried.txt"), "carried, then changed\n");
		const moved = { ...task, baseCommit: await armBaseCommit(worktree) };
		expect(moved.baseCommit).not.toBe(task.baseCommit);
		expect(await workedAgain(new ArmResumeStore(dir, 2), moved, arm("a1", "relay"))).toBe(1);
		expect(await workedAgain(new ArmResumeStore(dir, 2), moved, arm("a1", "relay", { budgetUsd: 2 }))).toBe(1);
		expect(await workedAgain(new ArmResumeStore(dir, 2), moved, arm("a1", "relay", { budgetUsd: 2 }))).toBe(0);
	});

	it("makes the same base commit from the same files on the same HEAD, so a later run can tell", async () => {
		const base = await armBaseCommit(worktree);
		await new Promise((resolve) => setTimeout(resolve, 1100));
		expect(await armBaseCommit(worktree)).toBe(base);
		expect(base).toBe(task.baseCommit);
	});

	it("gives Claude Code a person's message as one more round once its current one ends, in the same copy", async () => {
		const steering = new ArmSteering();
		const events: Array<Record<string, unknown>> = [];
		setTimeout(() => steering.message("also write steered.txt"), 200);
		const [attempt] = await createRunArms({
			dir: join(root, "queue", "meta", "arms"),
			drivers: {
				"claude-code": cliArmDriver({
					harness: CLAUDE_CODE,
					allowEnv: ["FAKE_*"],
					env: personEnv({ FAKE_CLAUDE_MODE: "file", FAKE_CLAUDE_DELAY_MS: "1500" }),
				}),
			},
			steering,
			onEvent: (event) => events.push(event),
		})(task, PROFILE, plan([arm("a1", "claude-code", { budgetUsd: 2 })]));
		expect(attempt?.ending).toBe("finished");
		const prompts = readFileSync(join(home, "claude-prompts.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { prompt: string; cwd: string });
		expect(prompts).toHaveLength(2);
		expect(prompts[1]?.cwd).toBe(attempt?.worktree);
		expect(prompts[1]?.prompt).toContain(
			"You have already worked on this task, and your change is in this copy's working tree.",
		);
		expect(prompts[1]?.prompt).toContain("A person watching the run says: also write steered.txt");
		// Held to what was left of its budget: $2 less the first round's $0.25.
		const call = JSON.parse(readFileSync(join(home, "claude-call.json"), "utf8")) as { args: string[] };
		expect(call.args[call.args.indexOf("--max-budget-usd") + 1]).toBe("1.75");
		// Both rounds' work, steps and cost.
		expect(attempt?.diff).toContain("+++ b/steered.txt");
		expect(attempt?.steps).toHaveLength(2);
		expect(attempt?.costUsd).toBeCloseTo(0.5, 9);
		expect(events).toContainEqual({
			type: "control.applied",
			action: "message",
			text: "also write steered.txt",
			arm: "a1",
		});
	});

	it("never steers Relay's arm itself, which reads the control channel", async () => {
		const steering = new ArmSteering();
		steering.message("hello");
		const relay = new ScriptedRelay(join(root, "sessions"));
		await createRunArms({
			dir: join(root, "queue", "meta", "arms"),
			drivers: { relay: new RelayArmDriver({ request: request(), runnerFor: () => relay }) },
			steering,
		})(task, PROFILE, plan([arm("a1", "relay")]));
		expect(relay.requests).toHaveLength(1);
	});

	it("stops a Claude Code arm once a person lowers the budget below what it has spent", async () => {
		const steering = new ArmSteering();
		const started = Date.now();
		// Once it is working and spending, the person lowers the task's budget.
		const lowering = setInterval(() => {
			if (!existsSync(join(home, "claude-call.json"))) return;
			clearInterval(lowering);
			setTimeout(() => steering.budget(0.05), 200);
		}, 20);
		const lines: string[] = [];
		const [attempt] = await createRunArms({
			dir: join(root, "queue", "meta", "arms"),
			drivers: {
				"claude-code": cliArmDriver({
					harness: CLAUDE_CODE,
					allowEnv: ["FAKE_*"],
					env: personEnv({ FAKE_CLAUDE_MODE: "spend" }),
					log: (line) => lines.push(line),
				}),
			},
			steering,
		})(task, PROFILE, plan([arm("a1", "claude-code", { budgetUsd: 1000 })]));
		expect(attempt?.ending).toBe("stopped-at-budget");
		expect(Date.now() - started).toBeLessThan(15_000);
		expect(lines.some((line) => line.includes("is stopped: a person set the task's budget to $0.05"))).toBe(true);
		// A raised budget never gives an arm more than its share.
		const control = new ArmSteering();
		const reader = control.forArm();
		control.budget(50);
		expect(reader.limitUsd(1)).toBe(1);
		control.budget(0.5);
		expect(reader.limitUsd(1)).toBe(0.5);
	});

	it("stops Codex on this machine on time, since it says what it spent only when its turn ends, and says so", async () => {
		const lines: string[] = [];
		const minute = CODEX.minuteUsd?.("gpt-5.6-sol", personEnv()) ?? 0;
		expect(minute).toBeCloseTo(
			usageCostUsd("openai", "gpt-5.6-sol", { input: 20_000, cacheRead: 180_000, output: 4_000, cacheWrite: 0 }),
			9,
		);
		// About 1.5 seconds of work at that rate.
		const budget = (minute * 1.5) / 60;
		const started = Date.now();
		const [attempt] = await createRunArms({
			dir: join(root, "queue", "meta", "arms"),
			drivers: {
				codex: cliArmDriver({
					harness: CODEX,
					allowEnv: ["FAKE_*"],
					env: personEnv({ FAKE_CODEX_MODE: "hang" }),
					log: (line) => lines.push(line),
				}),
			},
		})(task, PROFILE, plan([arm("a1", "codex", { model: "openai/gpt-5.6-sol", budgetUsd: budget })]));
		const took = Date.now() - started;
		expect(attempt?.ending).toBe("stopped-at-budget");
		expect(took).toBeGreaterThanOrEqual(1400);
		expect(took).toBeLessThan(15_000);
		// What it spent is never said, so its cost is counted as its budget.
		expect(attempt?.costUsd).toBeCloseTo(budget, 9);
		expect(
			lines.some((line) =>
				line.includes("Codex says what it spent only when its turn ends, so it is stopped after about"),
			),
		).toBe(true);
		expect(lines.some((line) => line.includes("was stopped on time"))).toBe(true);
		// Claude Code says its spend as it goes, so it is never stopped on time.
		expect(CLAUDE_CODE.minuteUsd).toBeUndefined();
	});

	it("ends a Relay arm a person cancelled or paused so, for the router", async () => {
		for (const [result, ending] of [
			[{ cancelled: "not now" }, "cancelled"],
			[{ paused: "" }, "paused"],
		] as const) {
			const relay = new ScriptedRelay(join(root, `sessions-${ending}`), result);
			const [attempt] = await createRunArms({
				dir: join(root, "queue", "meta", `arms-${ending}`),
				drivers: { relay: new RelayArmDriver({ request: request(), runnerFor: () => relay }) },
			})(task, PROFILE, plan([arm("a1", "relay")]));
			expect(attempt?.ending).toBe(ending);
		}
	});
});

describe("a Relay arm on the queue's own runner (D-98)", () => {
	let root: string;
	let faux: FauxProviderRegistration;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "meta-relay-arm-"));
		faux = registerFauxProvider();
	});

	afterEach(() => {
		faux.unregister();
		rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 });
	});

	it("runs a real headless session in the arm's worktree, and reads its steps from the session", async () => {
		const repo = join(root, "repo");
		const agentDir = join(root, "agent");
		const stateDir = join(root, "state");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "base");
		const worktree = join(root, "worktrees", "t0001");
		git(repo, "worktree", "add", "-q", "-b", "relay/t0001", worktree, "main");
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
		const store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		const { task: queueTask } = await store.addTask({
			title: "Make relay.txt",
			brief: "Make relay.txt",
			budgets: { turns: 2 },
		});
		const makeFile: ToolDefinition = {
			name: "make_file",
			label: "make_file",
			description: "Writes relay.txt in the working folder.",
			parameters: Type.Object({}),
			execute: async (_id, _params, _signal, _update, ctx) => {
				writeFileSync(join(ctx.cwd, "relay.txt"), "from relay\n");
				return { content: [{ type: "text", text: "wrote relay.txt" }], details: {} };
			},
		};
		faux.setResponses([
			fauxAssistantMessage([fauxToolCall("make_file", {}, { id: "call-1" })], { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
			fauxAssistantMessage("still done"),
		]);
		const runner = new QueueTaskRunner({
			agentDir,
			sessionDir: join(stateDir, "sessions"),
			model: `${model.provider}/${model.id}`,
			limits: { gateRetries: 1 },
			detectStuck: false,
			requestCheck: false,
			customTools: [makeFile],
		});
		const signal = new AbortController().signal;
		const relay = new RelayArmDriver({
			request: { task: queueTask, cwd: worktree, attempt: 1, gates: ["test -f relay.txt"], base: "main", signal },
			runnerFor: () => runner,
		});
		const task: MetaTask = {
			id: queueTask.id,
			repoDir: repo,
			projectKey: "local/repo",
			request: queueTask.brief,
			baseCommit: await armBaseCommit(worktree),
			budgetUsd: Number.POSITIVE_INFINITY,
		};
		const [attempt] = await createRunArms({ dir: join(root, "arms"), drivers: { relay } })(
			task,
			{ ...PROFILE, runnable: { ok: true, checks: ["test -f relay.txt"] } },
			plan([arm("a1", "relay", { budgetUsd: Number.POSITIVE_INFINITY })]),
		);
		expect(attempt?.ending === "finished" || attempt?.ending === "stopped-at-budget").toBe(true);
		expect(attempt?.error).toBeUndefined();
		expect(attempt?.steps).toEqual([{ call: "make_file {}", output: "wrote relay.txt" }]);
		expect(attempt?.diff).toContain("+++ b/relay.txt");
		expect(existsSync(join(worktree, "relay.txt"))).toBe(false);
		const session = relay.results.get("a1")?.sessionFile;
		expect(session).toBeDefined();
		expect(queueTask.sessionFile).toBeUndefined();
	});
});

describe("Claude Code and Codex in E2B, behind the model proxy (D-98)", () => {
	let root: string;
	let repo: string;
	let worktree: string;
	let home: string;
	let bin: { claude: string; codex: string };
	let cloud: FakeE2BCloud;
	let tasks: E2BTasks;
	let task: MetaTask;
	const REAL_ANTHROPIC = "sk-ant-real-key-for-the-test";
	const REAL_OPENAI = "sk-openai-real-key-for-the-test";
	const KERNEL = { identity: "sha256:test-runtime", tarball: async () => new TextEncoder().encode("runtime") };

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "meta-e2b-"));
		repo = join(root, "repo");
		home = join(root, "home");
		mkdirSync(home, { recursive: true });
		bin = installFakeHarnesses(join(root, "bin"));
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "base");
		worktree = join(root, "queue", "worktrees", "t0001");
		git(repo, "worktree", "add", "-q", "-b", "relay/t0001", worktree, "main");
		cloud = new FakeE2BCloud(join(root, "cloud"));
		const agentDir = join(root, "agent");
		mkdirSync(agentDir);
		tasks = new E2BTasks({
			repo,
			repoKey: "repo-key",
			queueDir: join(root, "queue"),
			agentDir,
			commands: { initialize: [], maintenance: [], gates: [] },
			secrets: [],
			api: new E2BApi({ key: FAKE_E2B_KEY, baseUrl: FAKE_E2B_API, fetch: cloud.fetch }),
			kernel: KERNEL,
			fetch: cloud.fetch,
		});
		task = {
			id: "t0001",
			repoDir: repo,
			projectKey: "local/repo",
			request: "Write the file",
			baseCommit: await armBaseCommit(worktree),
			budgetUsd: 1,
		};
	});

	afterEach(() => {
		cloud.stopAll();
		removeFakeCloud(root);
	});

	/** The provider, standing in: a streamed answer with usage, and every call it was sent. */
	function provider(): { fetch: FetchLike; calls: Array<{ url: string; headers: Headers; body: string }> } {
		const calls: Array<{ url: string; headers: Headers; body: string }> = [];
		const fetchImpl: FetchLike = async (url, init) => {
			calls.push({
				url,
				headers: new Headers(init?.headers),
				body: init?.body ? Buffer.from(init.body as Uint8Array).toString("utf8") : "",
			});
			const events = url.endsWith("/v1/messages")
				? [
						{
							type: "message_start",
							message: { model: "claude-sonnet-5-5", usage: { input_tokens: 1000, output_tokens: 1 } },
						},
						{ type: "content_block_delta", delta: { type: "text_delta", text: "hi" } },
						{ type: "message_delta", usage: { output_tokens: 500 } },
						{ type: "message_stop" },
					]
				: [
						{ type: "response.created", response: { model: "gpt-5.6-sol" } },
						{
							type: "response.completed",
							response: {
								model: "gpt-5.6-sol",
								usage: { input_tokens: 1000, output_tokens: 100, input_tokens_details: { cached_tokens: 0 } },
							},
						},
					];
			const encoder = new TextEncoder();
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					for (const event of events) {
						controller.enqueue(encoder.encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
					}
					controller.close();
				},
			});
			return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
		};
		return { fetch: fetchImpl, calls };
	}

	function driver(harness: typeof CLAUDE_CODE, fetchImpl: FetchLike, env: NodeJS.ProcessEnv, withE2B = true) {
		return cliArmDriver({
			harness,
			env,
			...(withE2B
				? {
						e2b: {
							open: (input) => tasks.openAt(input),
							// What the harness is there: the fake, told to call its model through the proxy.
							install: (installed) => ({
								command: "true",
								binary: proxied(installed.id === "codex" ? bin.codex : bin.claude),
							}),
							fetch: fetchImpl,
						},
					}
				: {}),
		});
	}

	/** A wrapper that runs a fake harness in its proxy mode, since the sandbox gets none of this machine's variables. */
	function proxied(fake: string): string {
		const wrapper = `${fake}-in-sandbox`;
		writeFileSync(
			wrapper,
			`#!/bin/sh\nFAKE_CLAUDE_MODE=proxy FAKE_CODEX_MODE=proxy exec ${JSON.stringify(fake)} "$@"\n`,
		);
		chmodSync(wrapper, 0o755);
		return wrapper;
	}

	function env(extra: Record<string, string>): NodeJS.ProcessEnv {
		return {
			PATH: `${dirname(bin.claude)}${delimiter}${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
			HOME: home,
			...extra,
		};
	}

	it("runs Claude Code in the sandbox with its calls made here, metered, and its work back in the arm's worktree", async () => {
		const upstream = provider();
		const events: Array<Record<string, unknown>> = [];
		const [attempt] = await createRunArms({
			dir: join(root, "queue", "meta", "arms"),
			drivers: {
				"claude-code": driver(CLAUDE_CODE, upstream.fetch, env({ ANTHROPIC_API_KEY: REAL_ANTHROPIC })),
			},
			onEvent: (event) => events.push(event),
		})(task, PROFILE, plan([arm("a1", "claude-code", { where: "e2b" })]));
		// D-98's amendment: its sandbox's cost is in its cost, and in the run's log as the queue's own attempts' are.
		const sandboxEvent = events.find((event) => event.type === "attempt.sandbox");
		expect(sandboxEvent).toMatchObject({ arm: "a1", inSpend: true, usd: attempt?.sandboxUsd });
		expect(typeof sandboxEvent?.sandboxId).toBe("string");
		expect(attempt?.error).toBeUndefined();
		expect(attempt?.ending).toBe("finished");
		// Two calls, each 1,000 tokens in and 500 out at Relay's price for claude-sonnet-5-5, and the sandbox's time.
		expect(attempt?.sandboxUsd).toBeGreaterThan(0);
		expect((attempt?.costUsd ?? 0) - (attempt?.sandboxUsd ?? 0)).toBeCloseTo(2 * ((1000 * 2 + 500 * 10) / 1e6), 9);
		expect(attempt?.steps).toEqual([
			{ call: "Write claude.txt (12 characters):\nfrom claude\n", output: "File created successfully" },
		]);
		// Its work came back to the arm's worktree here.
		expect(readFileSync(join(attempt?.worktree ?? "", "claude.txt"), "utf8")).toBe("from claude\n");
		expect(attempt?.diff).toContain("+++ b/claude.txt");
		// The calls went to the provider from here, with the person's key added here.
		expect(upstream.calls.map((call) => call.url)).toEqual([
			"https://api.anthropic.com/v1/messages",
			"https://api.anthropic.com/v1/messages",
		]);
		for (const call of upstream.calls) {
			expect(call.headers.get("x-api-key")).toBe(REAL_ANTHROPIC);
			expect(call.headers.get("anthropic-version")).toBe("2023-06-01");
			expect(call.headers.get("authorization")).toBeNull();
			expect(JSON.parse(call.body).model).toBe("claude-sonnet-5-5");
		}
		// The sandbox never had the key: not in a process it ran, its variables or the files written there.
		const sandbox = [...cloud.sandboxes.values()].find((each) => existsSync(join(each.home, "claude-call.json")));
		if (!sandbox) throw new Error("the harness ran in no sandbox");
		const harnessCall = JSON.parse(readFileSync(join(sandbox.home, "claude-call.json"), "utf8")) as {
			args: string[];
			env: Record<string, string>;
		};
		expect(harnessCall.env.ANTHROPIC_API_KEY).toBe("relay-model-proxy");
		expect(harnessCall.env.ANTHROPIC_BASE_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
		expect(harnessCall.args).toContain("bypassPermissions");
		expect(JSON.stringify(harnessCall)).not.toContain(REAL_ANTHROPIC);
		expect(JSON.stringify(cloud.processes)).not.toContain(REAL_ANTHROPIC);
		expect(readFileSync(join(sandbox.home, ".relay-task", "arm-proxy", "settings.json"), "utf8")).not.toContain(
			REAL_ANTHROPIC,
		);
		// The answers streamed back to the harness through the proxy.
		const answers = readFileSync(join(sandbox.home, "claude-answers.txt"), "utf8");
		expect(answers.match(/^200 event: message_start$/gmu)).toHaveLength(2);
		expect(answers.match(/"output_tokens":500/gu)).toHaveLength(2);
		// The sandbox is gone.
		expect([...cloud.sandboxes.values()].every((each) => each.killed)).toBe(true);
	});

	it("runs Codex there the same way, through a model provider of Relay's, with no need of its login here", async () => {
		const upstream = provider();
		const [attempt] = await createRunArms({
			dir: join(root, "queue", "meta", "arms"),
			drivers: {
				codex: driver(CODEX, upstream.fetch, env({ OPENAI_API_KEY: REAL_OPENAI, FAKE_CODEX_LOGGED_IN: "0" })),
			},
		})(task, PROFILE, plan([arm("a1", "codex", { where: "e2b" })]));
		expect(attempt?.error).toBeUndefined();
		expect(attempt?.ending).toBe("finished");
		expect((attempt?.costUsd ?? 0) - (attempt?.sandboxUsd ?? 0)).toBeCloseTo(
			usageCostUsd("openai", "gpt-5.6-sol", { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 }),
			9,
		);
		expect(attempt?.diff).toContain("+++ b/codex.txt");
		expect(upstream.calls.map((call) => call.url)).toEqual(["https://api.openai.com/v1/responses"]);
		expect(upstream.calls[0]?.headers.get("authorization")).toBe(`Bearer ${REAL_OPENAI}`);
		const sandbox = [...cloud.sandboxes.values()].find((each) => existsSync(join(each.home, "codex-call.json")));
		const harnessCall = JSON.parse(readFileSync(join(sandbox?.home ?? "", "codex-call.json"), "utf8")) as {
			args: string[];
			env: Record<string, string>;
		};
		expect(harnessCall.env.OPENAI_API_KEY).toBe("relay-model-proxy");
		expect(harnessCall.args).toContain("--dangerously-bypass-approvals-and-sandbox");
		expect(harnessCall.args).toContain('model_provider="relay"');
		expect(JSON.stringify(harnessCall)).not.toContain(REAL_OPENAI);
		expect(JSON.stringify(cloud.processes)).not.toContain(REAL_OPENAI);
	});

	it("refuses a call once the arm has spent its budget, and stops the arm there", async () => {
		const upstream = provider();
		const [attempt] = await createRunArms({
			dir: join(root, "queue", "meta", "arms"),
			drivers: {
				"claude-code": driver(CLAUDE_CODE, upstream.fetch, env({ ANTHROPIC_API_KEY: REAL_ANTHROPIC })),
			},
		})(task, PROFILE, plan([arm("a1", "claude-code", { where: "e2b", budgetUsd: 0.005 })]));
		expect(attempt?.ending).toBe("stopped-at-budget");
		expect(upstream.calls).toHaveLength(1);
		expect((attempt?.costUsd ?? 0) - (attempt?.sandboxUsd ?? 0)).toBeCloseTo((1000 * 2 + 500 * 10) / 1e6, 9);
		expect([...cloud.sandboxes.values()].every((each) => each.killed)).toBe(true);
	});

	it("ends the arm failed, in plain words, without a key here or without E2B in the run", async () => {
		const upstream = provider();
		const arms = createRunArms({
			dir: join(root, "queue", "meta", "arms"),
			drivers: {
				"claude-code": driver(CLAUDE_CODE, upstream.fetch, env({})),
				codex: driver(CODEX, upstream.fetch, env({ OPENAI_API_KEY: REAL_OPENAI }), false),
			},
		});
		const attempts = await arms(
			task,
			PROFILE,
			plan([arm("a1", "claude-code", { where: "e2b" }), arm("a2", "codex", { where: "e2b" })]),
		);
		expect(attempts.map((attempt) => [attempt.ending, attempt.error])).toEqual([
			[
				"failed",
				"Claude Code in E2B needs ANTHROPIC_API_KEY set on this machine: its model calls are made from here, so no key goes into the sandbox",
			],
			[
				"failed",
				"Codex cannot work in E2B in this queue run: E2B is on for queue tasks only with RELAY_E2B_TASKS=1 and an E2B key in E2B_API_KEY",
			],
		]);
		expect(cloud.sandboxes.size).toBe(0);
		expect(upstream.calls).toHaveLength(0);
	});
});
