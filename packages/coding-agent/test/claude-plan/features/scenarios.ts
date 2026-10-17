/**
 * Relay's feature flows as scenarios: what the model replies (the mock's script), what Relay is asked to do, and what
 * must come out. Each runs unchanged in every mode (world.ts); `run` asserts what holds in its mode and returns the
 * checkpoints that must equal the same scenario on the local anthropic loop.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AssistantMessage } from "@relay/ai";
import {
	pauseQueueNow,
	QueueStore,
	RunEventLog,
	type RunRequest,
	resumeQueueWork,
	runSupervisor,
	type Task,
	type TaskEvent,
	writeRunReport,
} from "@relay/supervisor";
import { Type } from "typebox";
import { expect } from "vitest";
import type { AgentSession } from "../../../src/core/agent-session.js";
import { deleteClaudePlanTranscripts } from "../../../src/core/claude-plan/cleanup.js";
import { CLAUDE_PLAN_CONVERSATION_CUSTOM_TYPE } from "../../../src/core/claude-plan/conversation-events.js";
import { readClaudePlanState, reseedPreamble } from "../../../src/core/claude-plan/lineage.js";
import { getClaudePlanConversationRegistry } from "../../../src/core/claude-plan/registry.js";
import { claudeTranscriptHasEntry, findClaudeTranscript } from "../../../src/core/claude-plan/transcripts.js";
import { CLAUDE_PLAN_UNATTENDED_REFUSED, isClaudePlanModel } from "../../../src/core/claude-plan/unattended.js";
import type { ToolDefinition } from "../../../src/core/extensions/index.js";
import { CONSULT_SYSTEM_PROMPT } from "../../../src/core/queue/decider.js";
import { DeciderBudget } from "../../../src/core/queue/router.js";
import { QueueTaskRunner } from "../../../src/core/queue/task-runner.js";
import { deleteSessionFile } from "../../../src/core/session-file-actions.js";
import type { ScriptedReply } from "../fakes/frames.js";
import type { MockResponse } from "../fakes/mock-messages-server.js";
import {
	assistantsOf,
	type FeatureMode,
	isClaudeCodeAddition,
	recordingTool,
	requestShape,
	textOf,
	type World,
} from "./world.js";

export type Checkpoints = Record<string, unknown>;

export interface Scenario {
	name: string;
	/** Modes it runs in (real mode only with CLAUDE_PLAN_SDK_DIR). Defaults to every mode. */
	modes?: FeatureMode[];
	/** The checkpoints that must match the anthropic run, or why the scenario cannot be compared fairly. */
	compare: string[] | { notComparable: string };
	run(world: World): Promise<Checkpoints>;
}

// Model replies

export const say = (text: string, usage?: ScriptedReply["usage"]): ScriptedReply => ({
	content: [{ type: "text", text }],
	...(usage ? { usage } : {}),
});

export const call = (id: string, name: string, input: Record<string, unknown>, text?: string): ScriptedReply => ({
	content: [...(text ? [{ type: "text" as const, text }] : []), { type: "tool_use", id, name, input }],
});

export function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

async function waitFor(condition: () => boolean, timeoutMs = 20_000, what = "condition"): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

// What came out

const isPlan = (world: World) => world.mode !== "anthropic";

/** The claude_plan_conversation entries of a session file: what the live path did to the transcript. */
function conversationEntries(
	sessionFile: string | undefined,
): Array<{ action: string; reason: string; sdkSessionId: string }> {
	if (!sessionFile || !existsSync(sessionFile)) return [];
	return readFileSync(sessionFile, "utf8")
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { type: string; customType?: string; data?: Record<string, string> })
		.filter((entry) => entry.type === "custom" && entry.customType === CLAUDE_PLAN_CONVERSATION_CUSTOM_TYPE)
		.map((entry) => ({
			action: entry.data?.action ?? "",
			reason: entry.data?.reason ?? "",
			sdkSessionId: entry.data?.sdkSessionId ?? "",
		}));
}

function stopReasons(session: AgentSession): string[] {
	return assistantsOf(session).map((message) => message.stopReason);
}

/** The shapes of the turn requests (requestShape leaves out what Claude Code adds on its own). */
function turnShapes(world: World): string[][] {
	return world.turnRequests().map((request) => requestShape(request));
}

function requestText(world: World, index: number): string {
	return JSON.stringify(world.turnRequests()[index]?.body ?? {});
}

/** How many times a tool_use id appears in a request's history. */
function toolUseCount(world: World, index: number, id: string): number {
	return requestText(world, index).split(`"type":"tool_use","id":"${id}"`).length - 1;
}

function systemText(world: World, index: number): string {
	const body = world.turnRequests()[index]?.body as { system?: string | Array<{ text: string }> } | undefined;
	if (!body?.system) return "";
	return typeof body.system === "string" ? body.system : body.system.map((block) => block.text).join("\n");
}

const gateFails = `${process.execPath} -e "console.error('gate failed: tests are red'); process.exit(1)"`;

// A 1x1 PNG.
const PNG_1X1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

// The queue

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

interface QueueWorld {
	repo: string;
	stateDir: string;
	worktreesDir: string;
	store: QueueStore;
}

async function queueWorld(world: World, settings: Record<string, unknown>): Promise<QueueWorld> {
	const repo = join(world.root, "repo");
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	git(repo, "config", "user.name", "Test");
	git(repo, "config", "user.email", "test@example.com");
	git(repo, "config", "commit.gpgsign", "false");
	writeFileSync(join(repo, "README.md"), "base\n");
	git(repo, "add", "README.md");
	git(repo, "commit", "-q", "-m", "base");
	// The global settings a queue's sessions read: unattended use of the plan opted into, as `relay queue` requires.
	writeFileSync(
		join(world.agentDir, "settings.json"),
		JSON.stringify({ claude: { allowUnattended: true }, ...settings }),
	);
	const stateDir = join(world.root, "state");
	const store = await QueueStore.init(stateDir, {
		repo: { owner: "local", name: "repo", path: repo },
		baseBranch: "main",
	});
	return { repo, stateDir, worktreesDir: join(world.root, "worktrees"), store };
}

function stepTool(
	worktreesDir: string,
	name: string,
	file: string,
	during: () => Promise<void> = async () => {},
): ToolDefinition {
	return {
		name,
		label: name,
		description: `Does one step of the task and writes ${file}.`,
		parameters: Type.Object({}),
		execute: async () => {
			await during();
			const [worktree] = existsSync(worktreesDir) ? readdirSync(worktreesDir) : [];
			writeFileSync(join(worktreesDir, worktree ?? "", file), "done\n");
			return { content: [{ type: "text", text: `wrote ${file}` }], details: {} };
		},
	} as ToolDefinition;
}

// Scenarios

export const scenarios: Scenario[] = [
	{
		name: "a goal with a budget-limit steer",
		compare: ["stopReasons", "turnRequests", "shapes", "toolRuns", "goal"],
		async run(world) {
			const tool = recordingTool("ipython", () => ({ content: [{ type: "text", text: "42" }] }));
			const session = await world.session({
				customTools: [tool],
				initialGoal: { objective: "Compute 6*7 with ipython", tokenBudget: 10 },
			});
			// The first reply alone uses more than the budget: Relay marks the goal budget_limited and steers the next turn.
			world.script({
				turns: [
					call("toolu_goal_1", "ipython", { code: "6*7" }, "Computing."),
					say("Stopping at the budget: 6*7 = 42."),
				],
			});
			await session.prompt("go");
			await session.waitForIdle();
			const second = requestText(world, 1);
			expect(second).toContain("The active thread goal has reached its token budget.");
			expect(second).toContain('"tool_use_id":"toolu_goal_1"');
			if (isPlan(world)) {
				// Delivered as a real user turn after the tool batch (PostToolBatch stop, then the prompt).
				expect(second).toContain("PostToolBatch hook stopped continuation: The user sent a new message.");
				expect(second).not.toContain("The user sent a new message while you were working");
			}
			const goal = session.goalState;
			expect(goal).toMatchObject({ status: "budget_limited", active: false });
			const checkpoints = {
				stopReasons: stopReasons(session),
				turnRequests: world.turnRequests().length,
				shapes: turnShapes(world),
				toolRuns: tool.runs,
				goal: { status: goal.status, active: goal.active, continuationsUsed: goal.continuationsUsed },
			};
			session.dispose();
			return checkpoints;
		},
	},
	{
		name: "an /unattended gate failure followed by a continuation (claude.allowUnattended true)",
		compare: ["stopReasons", "turnRequests", "shapes", "continuationsUsed"],
		async run(world) {
			const session = await world.session({
				settings: { claude: { allowUnattended: true } },
				customTools: [recordingTool("ipython", () => ({ content: [{ type: "text", text: "ok" }] }))],
				autonomous: { enabled: true, maxContinuations: 1, gates: { commands: [gateFails], maxRetries: 2 } },
			});
			world.script({ turns: [say("Done: the change is in."), say("I will fix the failing tests.")] });
			await session.prompt("Make the tests pass.");
			await session.waitForIdle();
			const continuation = requestText(world, 1);
			expect(continuation).toContain("Autonomous quality gate failed (attempt 1/2)");
			expect(continuation).toContain("gate failed: tests are red");
			const status = session.getAutonomousStatus();
			const checkpoints = {
				stopReasons: stopReasons(session),
				turnRequests: world.turnRequests().length,
				shapes: turnShapes(world),
				continuationsUsed: status.continuationsUsed,
			};
			session.dispose();
			return checkpoints;
		},
	},
	{
		name: "unattended use refused without claude.allowUnattended",
		modes: ["fake", "real"],
		compare: {
			notComparable:
				"The refusal exists only on the Claude plan route: an API key session runs autonomous mode without an opt-in.",
		},
		async run(world) {
			const autonomous = await world.session({
				customTools: [recordingTool("ipython", () => ({ content: [{ type: "text", text: "ok" }] }))],
				autonomous: { enabled: true, maxContinuations: 1, gates: { commands: [gateFails], maxRetries: 2 } },
			});
			world.script({ turns: [say("should never be asked")] });
			await autonomous.prompt("Make the tests pass.");
			await autonomous.waitForIdle();
			const last = assistantsOf(autonomous).at(-1);
			expect(last?.stopReason).toBe("error");
			expect(last?.errorMessage).toBe(CLAUDE_PLAN_UNATTENDED_REFUSED);
			autonomous.dispose();

			// An interactive session runs, and turning unattended mode on is refused in the same words.
			const interactive = await world.session({
				customTools: [recordingTool("ipython", () => ({ content: [{ type: "text", text: "ok" }] }))],
			});
			await interactive.prompt("/unattended on");
			await interactive.waitForIdle();
			expect(interactive.getAutonomousStatus().enabled).toBe(false);
			expect(JSON.stringify(interactive.messages)).toContain(`Command failed: ${CLAUDE_PLAN_UNATTENDED_REFUSED}`);
			expect(world.mock.messageRequests()).toHaveLength(0);
			interactive.dispose();
			return {};
		},
	},
	{
		name: "a queue task with a gate and a turn budget, paused, then resumed in a new process",
		compare: ["firstRun", "secondRun", "history", "resumedShape", "steps", "turnRequests"],
		async run(world) {
			const queue = await queueWorld(world, { retry: { enabled: false } });
			const { store, repo, stateDir, worktreesDir } = queue;
			const { task } = await store.addTask({
				title: "Write step.txt",
				brief: "Write step.txt",
				budgets: { turns: 4 },
			});
			// A live run: this process stands in for the one `relay queue run` locks the queue with.
			writeFileSync(join(stateDir, "supervisor.pid"), `${process.pid}\n`);
			const pausedStep = stepTool(worktreesDir, "paused_step", "step.txt", async () => {
				await pauseQueueNow(store, "lunch");
			});
			const afterPause = stepTool(worktreesDir, "after_pause", "after-pause.txt");
			const runner = (since: number) =>
				new QueueTaskRunner({
					agentDir: world.agentDir,
					sessionDir: join(stateDir, "sessions"),
					model: world.modelSpec,
					limits: { gateRetries: 1 },
					detectStuck: false,
					controlDir: stateDir,
					controlSince: since,
					customTools: [pausedStep, afterPause],
				});
			world.script({
				turns: [call("toolu_q_1", "paused_step", {}, "First step.")],
				fallback: say("Still working on it."),
			});
			const gates = { initialize: [], maintenance: [], gates: ["test -f step.txt"] };
			const runsAlone = (each: Task) => isClaudePlanModel(each.route?.model ?? world.modelSpec);

			const first = await runSupervisor({
				repo,
				store,
				runner: runner(0),
				commands: gates,
				worktreesDir,
				runsAlone,
			});
			expect(first).toMatchObject({ paused: 1, interrupted: 1, verified: 0, stopReason: "paused" });
			const [paused] = (await store.read()).tasks;
			expect(paused).toMatchObject({ status: "queued", attempts: 0 });
			const sessionFile = paused?.sessionFile ?? "";
			const requestsBefore = world.turnRequests().length;

			// A new Relay process: every Claude Code conversation of this one is gone.
			await world.restartProcess();
			await resumeQueueWork(store);
			rmSync(join(stateDir, "supervisor.pid"), { force: true });
			const second = await runSupervisor({
				repo,
				store,
				runner: runner(Date.now()),
				commands: gates,
				worktreesDir,
				runsAlone,
			});
			const [resumed] = (await store.read()).tasks;
			expect(second, resumed?.lastFailure).toMatchObject({ verified: 1 });
			expect(resumed?.sessionFile).toBe(sessionFile);
			expect(readFileSync(sessionFile, "utf8")).toContain("stopped part-way through attempt 1 of 2");
			// Lossless: the resumed request holds the paused session's tool call exactly once, with its result.
			expect(toolUseCount(world, requestsBefore, "toolu_q_1")).toBe(1);
			expect(requestText(world, requestsBefore)).toContain('"tool_use_id":"toolu_q_1"');
			if (isPlan(world)) {
				const entries = conversationEntries(sessionFile);
				expect(entries.map((entry) => entry.action)).toEqual(["start", "resume"]);
				expect(entries[1]?.sdkSessionId).toBe(entries[0]?.sdkSessionId);
				expect(requestText(world, requestsBefore)).not.toContain("Relay restarted this conversation");
			}
			const worktree = join(worktreesDir, task.id);
			return {
				firstRun: { paused: first.paused, interrupted: first.interrupted, stopReason: first.stopReason },
				secondRun: { verified: second.verified, parked: second.parked },
				history: resumed?.history.map((entry) => [entry.outcome, entry.attempt, entry.turns]),
				resumedShape: turnShapes(world)[requestsBefore],
				turnRequests: world.turnRequests().length,
				steps: {
					step: existsSync(join(worktree, "step.txt")),
					afterPause: existsSync(join(worktree, "after-pause.txt")),
				},
			};
		},
	},
	{
		name: "a queue task that reports itself blocked lands under Needs you",
		compare: ["summary", "history", "turnRequests"],
		async run(world) {
			const { store, repo, stateDir, worktreesDir } = await queueWorld(world, { retry: { enabled: false } });
			await store.addTask({ title: "Reach the service", brief: "Reach the service", budgets: { turns: 6 } });
			const blockedStep = stepTool(worktreesDir, "probe_service", "probe.txt", async () => {
				const [worktree] = readdirSync(worktreesDir);
				writeFileSync(
					join(worktreesDir, worktree ?? "", "BLOCKED.md"),
					"# Blocked\n\nThe service cannot be reached.\n",
				);
			});
			// D-74: the first report gets the second attempt, which reports it again; then the task is parked.
			world.script({
				turns: [
					call("toolu_b_1", "probe_service", {}, "Probing the service."),
					call("toolu_b_2", "probe_service", {}, "Probing the service again."),
				],
				fallback: say("Waiting."),
			});
			const startedAt = Date.now();
			const events = new RunEventLog(join(world.root, "run"), "r1");
			const summary = await runSupervisor({
				repo,
				store,
				events,
				runner: new QueueTaskRunner({
					agentDir: world.agentDir,
					sessionDir: join(stateDir, "sessions"),
					model: world.modelSpec,
					limits: { gateRetries: 1 },
					detectStuck: false,
					customTools: [blockedStep],
				}),
				commands: { initialize: [], maintenance: [], gates: ["true"] },
				worktreesDir,
			});
			const [saved] = (await store.read()).tasks;
			expect(saved?.parkedReason).toContain("The agent reported it is blocked: The service cannot be reached.");
			const report = readFileSync(
				await writeRunReport({
					dir: stateDir,
					runId: "r1",
					repo,
					repoName: "local/repo",
					store,
					startedAt,
					eventsFile: events.file,
				}),
				"utf8",
			);
			expect(report).toContain("## Needs you");
			expect(report).toMatch(/Unblock .*Reach the service/);
			return {
				summary: { parked: summary.parked, retried: summary.retried, verified: summary.verified },
				history: saved?.history.map((entry) => [entry.outcome, entry.turns]),
				turnRequests: world.turnRequests().length,
			};
		},
	},
	{
		name: "a nested rlm child",
		compare: ["parentStops", "childStops", "turnRequests", "childOutcome"],
		async run(world) {
			const registry = getClaudePlanConversationRegistry();
			const limits = registry.limits;
			// One streaming conversation at a time: a parked parent must not count, or its child could never start.
			registry.limits = { ...limits, maxStreaming: 1 };
			let parent: AgentSession | undefined;
			let parentStateWhileChildRan: string | undefined;
			let childSessionFile: string | undefined;
			let child: AgentSession | undefined;
			let childOutcome: string | undefined;
			const spawn = recordingTool("ipython", async () => {
				const handle = await parent!.runRlmChild("Say hi to the parent.");
				const done = deferred<string>();
				const unsubscribe = parent!.subscribe((event) => {
					if (event.type !== "rlm_child_update" || event.child.id !== handle.rlm_child_id) return;
					if (event.child.status === "running") {
						parentStateWhileChildRan ??= registry.get(parent!.sessionId)?.state;
					}
					if (["done", "failed", "cancelled"].includes(event.child.status)) {
						done.resolve(`${event.child.status}: ${event.child.answerPreview ?? event.child.error ?? ""}`);
					}
				});
				childOutcome = await done.promise;
				unsubscribe();
				child = parent!.getRlmChildSession(handle.rlm_child_id);
				childSessionFile = child?.sessionFile;
				return { content: [{ type: "text", text: `child ${childOutcome}` }] };
			});
			parent = await world.session({ customTools: [spawn] });
			world.script({
				turns: [
					call("toolu_rlm_1", "ipython", { code: 'await rlm.run("Say hi to the parent.")' }),
					say("Hi from the child."),
					say("The child said hi."),
				],
			});
			await parent.prompt("Ask a subagent to say hi.");
			await parent.waitForIdle();
			expect(childOutcome).toBe("done: Hi from the child.");
			if (isPlan(world)) {
				expect(parentStateWhileChildRan).toBe("parked");
				const parentEntries = conversationEntries(parent.sessionManager.getSessionFile());
				const childEntries = conversationEntries(childSessionFile);
				expect(parentEntries.map((entry) => entry.action)).toEqual(["start"]);
				expect(childEntries.map((entry) => entry.action)).toEqual(["start"]);
				expect(childEntries[0]?.sdkSessionId).not.toBe(parentEntries[0]?.sdkSessionId);
			}
			const checkpoints = {
				parentStops: stopReasons(parent),
				childStops: child ? stopReasons(child) : undefined,
				turnRequests: world.turnRequests().length,
				childOutcome,
			};
			registry.limits = limits;
			parent.dispose();
			return checkpoints;
		},
	},
	{
		name: "forced compaction, then reseed",
		compare: ["stopReasons", "turnRequests", "oneShotRequests", "toolRuns", "answer"],
		async run(world) {
			const tool = recordingTool("ipython", () => ({ content: [{ type: "text", text: "42" }] }));
			const session = await world.session({
				customTools: [tool],
				settings: { compaction: { enabled: true, reserveTokens: 16_384, keepRecentTokens: 1 } },
			});
			world.script({
				turns: [
					call("toolu_c_1", "ipython", { code: "6*7" }, "Computing."),
					say("It is 42."),
					say("Doubled, it is 84."),
				],
				oneShots: [say("Summary: the user asked for 6*7; ipython returned 42; the answer given was 42.")],
			});
			await session.prompt("Compute 6*7 with ipython.");
			await session.waitForIdle();
			await session.compact();
			await session.prompt("Now double it.");
			await session.waitForIdle();
			const after = requestText(world, 2);
			if (isPlan(world)) {
				expect(after).toContain(reseedPreamble("compaction"));
				// The history goes as text: nothing the model could take for a call still to make.
				expect(toolUseCount(world, 2, "toolu_c_1")).toBe(0);
				const entries = conversationEntries(session.sessionManager.getSessionFile());
				expect(entries.map((entry) => entry.action)).toEqual(["start", "reseed"]);
				expect(entries[1]?.reason).toMatch(/^compaction/);
			}
			const checkpoints = {
				stopReasons: stopReasons(session),
				turnRequests: world.turnRequests().length,
				oneShotRequests: world.oneShotRequests().length,
				toolRuns: tool.runs,
				answer: textOf(assistantsOf(session).at(-1)),
			};
			session.dispose();
			return checkpoints;
		},
	},
	{
		name: "abort while streaming",
		compare: ["stopReasons", "turnRequests", "shapes", "answer"],
		async run(world) {
			const session = await world.session({
				customTools: [recordingTool("ipython", () => ({ content: [{ type: "text", text: "ok" }] }))],
			});
			const hold = deferred();
			world.script({
				turns: [
					say("Hi."),
					{ reply: { ...say("Here is a long answer that"), chunkSize: 5 }, holdBeforeStop: hold.promise },
					say("Picking up where I stopped."),
				] as MockResponse[],
			});
			await session.prompt("Hello.");
			await session.waitForIdle();
			let streamed = false;
			const unsubscribe = session.subscribe((event) => {
				if (event.type === "message_update") streamed = true;
			});
			const prompt = session.prompt("Write a long answer.");
			await waitFor(() => streamed, 20_000, "streamed text");
			await session.abort();
			hold.resolve();
			await prompt;
			unsubscribe();
			expect(assistantsOf(session).at(-1)?.stopReason).toBe("aborted");
			await session.prompt("Go on.");
			await session.waitForIdle();
			if (isPlan(world)) {
				// Relay's agent loop keeps its own aborted message (the partial, without Claude Code's transcript state), so
				// the next turn forks the transcript at the last whole turn, dropping the interrupted one: the model sees
				// what Relay's own loop sends, and the interrupted request never reaches it again.
				const entries = conversationEntries(session.sessionManager.getSessionFile());
				expect(entries.map((entry) => entry.action)).toEqual(["start", "resume"]);
				expect(entries[1]?.sdkSessionId).toBe(entries[0]?.sdkSessionId);
				expect(requestText(world, 2)).not.toContain("[Request interrupted by user]");
			}
			const checkpoints = {
				stopReasons: stopReasons(session),
				turnRequests: world.turnRequests().length,
				shapes: turnShapes(world),
				answer: textOf(assistantsOf(session).at(-1)),
			};
			session.dispose();
			return checkpoints;
		},
	},
	{
		name: "abort while parked",
		compare: ["stopReasons", "turnRequests", "shapes", "toolRuns", "answer"],
		async run(world) {
			const started = deferred();
			const tool = recordingTool("ipython", async (_params, signal) => {
				started.resolve();
				await new Promise<void>((_resolve, reject) => {
					if (signal?.aborted) reject(new Error("aborted"));
					signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				});
				return { content: [{ type: "text", text: "never" }] };
			});
			const session = await world.session({ customTools: [tool] });
			world.script({
				turns: [
					call("toolu_a_1", "ipython", { code: "import time; time.sleep(3600)" }),
					say("Understood, not running it."),
				],
			});
			const prompt = session.prompt("Run the long cell.");
			await started.promise;
			await session.abort();
			await prompt;
			await session.prompt("Never mind that cell.");
			await session.waitForIdle();
			const second = requestText(world, 1);
			// Relay's own aborted result reaches the model, once, with the new message.
			expect(second).toContain('"tool_use_id":"toolu_a_1"');
			expect(toolUseCount(world, 1, "toolu_a_1")).toBe(1);
			if (isPlan(world)) {
				expect(second).not.toContain("The tool call was interrupted before a result was received");
				const entries = conversationEntries(session.sessionManager.getSessionFile());
				expect(entries.map((entry) => entry.action)).toEqual(["start"]);
			}
			const checkpoints = {
				stopReasons: stopReasons(session),
				turnRequests: world.turnRequests().length,
				shapes: turnShapes(world),
				toolRuns: tool.runs.length,
				answer: textOf(assistantsOf(session).at(-1)),
			};
			session.dispose();
			return checkpoints;
		},
	},
	{
		name: "kill -9 of Claude Code while parked, then a lossless resume",
		compare: ["stopReasons", "turnRequests", "shapes", "toolRuns", "answer"],
		async run(world) {
			const release = deferred();
			const started = deferred();
			const tool = recordingTool("ipython", async () => {
				started.resolve();
				await release.promise;
				return { content: [{ type: "text", text: "42" }] };
			});
			const session = await world.session({ customTools: [tool] });
			world.script({ turns: [call("toolu_k_1", "ipython", { code: "6*7" }, "Computing."), say("It is 42.")] });
			const prompt = session.prompt("Compute 6*7 with ipython.");
			await started.promise;
			if (isPlan(world)) {
				// Once Claude Code has written the call to its transcript: a kill before that (milliseconds after the call's
				// frame) leaves no entry to resume at, and Relay reseeds instead (docs/claude-plan-spike.md, S9's facts).
				const state = readClaudePlanState(assistantsOf(session).at(-1));
				expect(state).toBeDefined();
				await waitFor(
					() => claudeTranscriptHasEntry(world.configDir, state!.sdkSessionId, state!.leafUuid),
					10_000,
					"the transcript to hold the call",
				);
				await world.killClaudeCode(session.sessionId);
				await waitFor(
					() => getClaudePlanConversationRegistry().get(session.sessionId) === undefined,
					10_000,
					"the conversation to close",
				);
			}
			release.resolve();
			await prompt;
			await session.waitForIdle();
			expect(toolUseCount(world, 1, "toolu_k_1")).toBe(1);
			expect(requestText(world, 1)).toContain('"tool_use_id":"toolu_k_1"');
			if (isPlan(world)) {
				const entries = conversationEntries(session.sessionManager.getSessionFile());
				expect(entries.map((entry) => entry.action)).toEqual(["start", "resume"]);
				expect(entries[1]?.sdkSessionId).toBe(entries[0]?.sdkSessionId);
				// Relay's result, not the CLI's "interrupted" stand-in.
				expect(requestText(world, 1)).not.toContain("The tool call was interrupted before a result was received");
			}
			const checkpoints = {
				stopReasons: stopReasons(session),
				turnRequests: world.turnRequests().length,
				shapes: turnShapes(world),
				toolRuns: tool.runs.length,
				answer: textOf(assistantsOf(session).at(-1)),
			};
			session.dispose();
			return checkpoints;
		},
	},
	{
		name: "a quota pause until resetsAt in an unattended session",
		// The real binary signed in with an API key (all these suites ever use) reads the plan's usage-limit headers as an
		// ordinary 429 and retries it itself (S12, real mode): its usage-limit path needs a claude.ai login.
		modes: ["fake"],
		compare: {
			notComparable:
				"An API key has no plan usage limit: the anthropic provider reads a 429 as a rate limit and retries with backoff, with no resetsAt to wait for.",
		},
		async run(world) {
			const resetsAt = Math.ceil(Date.now() / 1000) + 2;
			const session = await world.session({
				settings: { claude: { allowUnattended: true }, retry: { enabled: true, baseDelayMs: 1, maxDelayMs: 50 } },
				customTools: [recordingTool("ipython", () => ({ content: [{ type: "text", text: "ok" }] }))],
				// A goal makes the session unattended; its budget ends it after the reply.
				initialGoal: { objective: "Say hello once", tokenBudget: 1 },
			});
			world.script({
				turns: [
					{
						error: {
							status: 429,
							type: "rate_limit_error",
							message: "Usage limit reached for the five-hour window.",
							headers: {
								"anthropic-ratelimit-unified-status": "rejected",
								"anthropic-ratelimit-unified-reset": String(resetsAt),
								"anthropic-ratelimit-unified-representative-claim": "five_hour",
							},
						},
					},
				],
				fallback: say("Hello."),
			});
			const retryEvents: Array<{ delayMs: number }> = [];
			session.subscribe((event) => {
				if (event.type === "auto_retry_start") retryEvents.push({ delayMs: event.delayMs });
			});
			await session.prompt("go");
			await session.waitForIdle();
			const requests = world.turnRequests();
			// One rejected request, then nothing until the limit lifted, then the retry.
			expect(retryEvents.length).toBeGreaterThanOrEqual(1);
			expect(requests[1]!.receivedAt).toBeGreaterThanOrEqual(resetsAt * 1000);
			const failed = assistantsOf(session).find((message) => message.stopReason === "error");
			expect(failed).toBeUndefined();
			session.dispose();
			return {};
		},
	},
	{
		name: "a quota limit in the queue requeues the task without spending an attempt",
		// As above: the real binary on an API key retries the 429 itself.
		modes: ["fake"],
		compare: {
			notComparable:
				"An API key has no plan usage limit: the anthropic provider reads a 429 as a rate limit and retries with backoff, with no resetsAt to wait for.",
		},
		async run(world) {
			const { store, repo, stateDir, worktreesDir } = await queueWorld(world, {
				retry: { enabled: true, baseDelayMs: 1, maxDelayMs: 50 },
			});
			await store.addTask({ title: "On the plan", brief: "On the plan", budgets: { turns: 3 } });
			// Lifts in three hours: past what an unattended session waits for, so the queue takes it.
			const resetsAt = Math.floor(Date.now() / 1000) + 3 * 3600;
			world.script({
				turns: [
					{
						error: {
							status: 429,
							type: "rate_limit_error",
							message: "Usage limit reached for the five-hour window.",
							headers: {
								"anthropic-ratelimit-unified-status": "rejected",
								"anthropic-ratelimit-unified-reset": String(resetsAt),
								"anthropic-ratelimit-unified-representative-claim": "five_hour",
							},
						},
					},
				],
			});
			const summary = await runSupervisor({
				repo,
				store,
				runner: new QueueTaskRunner({
					agentDir: world.agentDir,
					sessionDir: join(stateDir, "sessions"),
					model: world.modelSpec,
					limits: { gateRetries: 1 },
					detectStuck: false,
				}),
				commands: { initialize: [], maintenance: [], gates: ["true"] },
				worktreesDir,
				runsAlone: () => true,
			});
			expect(summary).toMatchObject({
				stopReason: "provider_limit",
				providerLimit: { retryAt: resetsAt * 1000 },
			});
			const [task] = (await store.read()).tasks;
			expect(task).toMatchObject({ status: "queued", attempts: 0 });
			expect(world.turnRequests()).toHaveLength(1);
			return {};
		},
	},
	{
		name: "a Decider consult through ask_decider",
		compare: ["consults", "turnRequests", "oneShotRequests", "stoppedAtTurnBudget"],
		async run(world) {
			const { repo, stateDir } = await queueWorld(world, { retry: { enabled: false } });
			const events: TaskEvent[] = [];
			world.script({
				turns: [call("toolu_d_1", "ask_decider", { question: "Middleware or gateway?" })],
				oneShots: [say(JSON.stringify({ direction: "continue", instructions: "Use middleware." }))],
				fallback: say("Working on it."),
			});
			const route = {
				tier: "fast" as const,
				row: "small-low-risk",
				reviewAtDone: false,
				model: world.modelSpec,
				decider: world.modelSpec,
				policyVersion: "abc123def456",
				routedAt: 1,
			};
			const task: Task = {
				id: "t0001",
				slug: "add-auth",
				title: "Add auth",
				brief: "Add auth to the API.",
				doneCriteria: ["requests without a token get 401"],
				source: { kind: "text" },
				priority: "normal",
				seq: 1,
				profile: { size: "S", risk: "low", kind: "code", crossFile: false, singleLanguage: true, testsExist: true },
				route,
				status: "running",
				attempts: 0,
				maxAttempts: 2,
				branch: "relay/add-auth",
				budgets: { turns: 2 },
				history: [],
				createdAt: 0,
				updatedAt: 0,
			} as Task;
			const request: RunRequest = {
				task,
				cwd: repo,
				attempt: 1,
				gates: ["true"],
				base: "main",
				signal: new AbortController().signal,
				onEvent: (event) => events.push(event),
				onDeciderCost: () => {},
			};
			const result = await new QueueTaskRunner({
				agentDir: world.agentDir,
				sessionDir: join(stateDir, "sessions"),
				model: world.modelSpec,
				detectStuck: false,
				limits: { gateRetries: 1 },
				decider: { model: world.modelSpec, budget: new DeciderBudget(undefined) },
			}).run(request);
			const consults = events
				.filter((event) => event.type.startsWith("consult."))
				.map((event) => [event.type, event.reason, event.direction ?? null]);
			expect(consults).toEqual([
				["consult.request", "design_choice", null],
				["consult.direction", "design_choice", "continue"],
			]);
			const decider = world.oneShotRequests()[0]?.body as { system?: unknown } | undefined;
			expect(JSON.stringify(decider?.system)).toContain(CONSULT_SYSTEM_PROMPT.slice(0, 60).replace(/"/g, '\\"'));
			expect(JSON.stringify(world.oneShotRequests()[0]?.body)).toContain("Middleware or gateway?");
			expect(requestText(world, 1)).toContain("The Decider says: Use middleware.");
			return {
				consults,
				turnRequests: world.turnRequests().length,
				oneShotRequests: world.oneShotRequests().length,
				stoppedAtTurnBudget: result.stoppedAtTurnBudget,
			};
		},
	},
	{
		name: "refine changing the prompt",
		compare: ["stopReasons", "turnRequests", "shapes", "oneShotRequests", "memoryInPrompt"],
		async run(world) {
			const session = await world.session({
				customTools: [recordingTool("ipython", () => ({ content: [{ type: "text", text: "ok" }] }))],
			});
			const memory = "The deploy target is the staging cluster named kestrel.";
			world.script({
				turns: [say("Hi."), say("Kestrel, the staging cluster.")],
				oneShots: [
					say(
						JSON.stringify({
							summary: "Remember the deploy target",
							rationale: "The user said so.",
							expectedOutcome: "The agent knows where to deploy.",
							edits: [
								{
									action: "create",
									kind: "memory",
									id: "deploy_target",
									title: "Deploy target",
									content: memory,
								},
							],
						}),
					),
				],
			});
			await session.prompt("Hello.");
			await session.waitForIdle();
			expect(systemText(world, 0)).not.toContain(memory);
			await session.refine({ instructions: "Remember that we deploy to the staging cluster kestrel." });
			await session.prompt("Where do we deploy?");
			await session.waitForIdle();
			const memoryInPrompt = systemText(world, 1).includes(memory);
			expect(memoryInPrompt).toBe(true);
			if (isPlan(world)) {
				const entries = conversationEntries(session.sessionManager.getSessionFile());
				expect(entries.map((entry) => [entry.action, entry.reason])).toEqual([
					["start", "new conversation"],
					["resume", "restart: system-prompt"],
				]);
			}
			const checkpoints = {
				stopReasons: stopReasons(session),
				turnRequests: world.turnRequests().length,
				shapes: turnShapes(world),
				oneShotRequests: world.oneShotRequests().length,
				memoryInPrompt,
			};
			session.dispose();
			return checkpoints;
		},
	},
	{
		name: "an image in a tool result",
		compare: ["stopReasons", "turnRequests", "shapes", "toolResultContent"],
		async run(world) {
			const tool = recordingTool("ipython", () => ({
				content: [
					{ type: "text", text: "Rendered the chart." },
					{ type: "image", data: PNG_1X1, mimeType: "image/png" },
				],
			}));
			const session = await world.session({ customTools: [tool] });
			world.script({ turns: [call("toolu_i_1", "ipython", { code: "plot()" }), say("The chart shows one dot.")] });
			await session.prompt("Plot it and describe it.");
			await session.waitForIdle();
			const body = world.turnRequests()[1]?.body as { messages: Array<{ role: string; content: unknown }> };
			const result = body.messages
				.flatMap((message) =>
					Array.isArray(message.content) ? (message.content as Array<Record<string, unknown>>) : [],
				)
				.find((block) => block.type === "tool_result" && block.tool_use_id === "toolu_i_1");
			const content = (result?.content ?? []) as Array<Record<string, unknown>>;
			if (isPlan(world)) {
				// Claude Code keeps the image as a file in its config dir and tells the model where.
				expect(content.at(-1)).toMatchObject({ type: "text", text: expect.stringContaining("[Image: source: ") });
				expect(String(content.at(-1)?.text)).toContain(world.configDir);
			}
			const image = content.find((block) => block.type === "image") as
				| { source?: { data?: string; media_type?: string } }
				| undefined;
			expect(image?.source).toMatchObject({ media_type: "image/png", data: PNG_1X1 });
			const checkpoints = {
				stopReasons: stopReasons(session),
				turnRequests: world.turnRequests().length,
				shapes: turnShapes(world),
				toolResultContent: content.filter((block) => !isClaudeCodeAddition(block)).map((block) => block.type),
			};
			session.dispose();
			if (isPlan(world)) {
				// Deleting the Relay session deletes the image Claude Code kept, with its transcript (privacy).
				const imageFile = /\[Image: source: ([^\]]+)\]/.exec(String(content.at(-1)?.text))?.[1];
				expect(imageFile && existsSync(imageFile)).toBe(true);
				const sdkSessionId = readClaudePlanState(
					session.messages.filter((message) => message.role === "assistant").at(-1) as AssistantMessage,
				)?.sdkSessionId;
				expect(sdkSessionId).toBeDefined();
				const previousConfig = process.env.CLAUDE_CONFIG_DIR;
				process.env.CLAUDE_CONFIG_DIR = world.configDir; // the in-process SDK reads it, as the child did
				try {
					const result = await deleteSessionFile(session.sessionManager.getSessionFile()!, {
						sessionsRoot: world.sessionsDir,
						deleteClaudePlanTranscripts: (ids) =>
							deleteClaudePlanTranscripts(ids, { agentDir: world.agentDir, configDir: world.configDir }),
					});
					expect(result.ok).toBe(true);
				} finally {
					if (previousConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
					else process.env.CLAUDE_CONFIG_DIR = previousConfig;
				}
				expect(existsSync(imageFile!)).toBe(false);
				expect(findClaudeTranscript(world.configDir, sdkSessionId!)).toBeUndefined();
			}
			return checkpoints;
		},
	},
	{
		name: "a classifier-style 400 surfaced verbatim and not retried",
		compare: {
			notComparable:
				"On an API key Relay retries an invalid_request once (agent-session's permanent-failure rule); on the Claude plan a repeat would be another request against the person's plan and another classifier hit, so it is not retried.",
		},
		async run(world) {
			const classifier =
				"This request was flagged by an automated classifier as third-party use of a Claude subscription. Use an API key for this app.";
			const session = await world.session({
				settings: { retry: { enabled: true, baseDelayMs: 1, maxDelayMs: 50 } },
				customTools: [recordingTool("ipython", () => ({ content: [{ type: "text", text: "ok" }] }))],
			});
			world.script({
				turns: [{ error: { status: 400, type: "invalid_request_error", message: classifier } }],
				fallback: say("Answered after the error."),
			});
			const failures: AssistantMessage[] = [];
			session.subscribe((event) => {
				if (
					event.type === "message_end" &&
					event.message.role === "assistant" &&
					event.message.stopReason === "error"
				) {
					failures.push(event.message);
				}
			});
			await session.prompt("Hello?");
			await session.waitForIdle();
			// The API's words reach the person as they were.
			expect(failures[0]?.errorMessage).toContain(classifier);
			if (isPlan(world)) {
				// Neither Claude Code nor Relay asked again.
				expect(world.turnRequests()).toHaveLength(1);
				expect(failures).toHaveLength(1);
				expect(stopReasons(session)).toEqual(["error"]);
				expect(assistantsOf(session).at(-1)?.errorMessage).toContain(classifier);
			}
			// The session goes on.
			await session.prompt("Try once more.");
			await session.waitForIdle();
			expect(textOf(assistantsOf(session).at(-1))).toBe("Answered after the error.");
			session.dispose();
			return {};
		},
	},
];
