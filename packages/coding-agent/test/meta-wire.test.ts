/**
 * D-103: the meta-harness wired. The one switch's rule, then a real supervisor working a queue with `RELAY_META=1` and
 * fakes everywhere: a scripted Relay worker, the fake `claude` of `fixtures/fake-harnesses.ts` on a PATH of the test's
 * own (the router finds it and asks whether it is signed in), the faux model provider for the verifier, a check machine
 * that answers by the files of the commit it gets, and a publisher that keeps what it was given. No E2B key is set, as
 * on most machines: Understand says the repository was not tried in a clean machine, and the queue's own checks stand
 * in. Nothing reaches a model, E2B or GitHub.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AssistantMessage,
	type Context,
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
	registerFauxProvider,
} from "@relay/ai";
import {
	type CheckRequest,
	type CheckResult,
	type CheckRunner,
	type GateRun,
	LOCAL_CHECKS,
	type PublishContext,
	type PullRequestRef,
	pullRequestBody,
	type QueueCommands,
	QueueStore,
	queueDirFor,
	RunEventLog,
	type RunRequest,
	type RunResult,
	runSupervisor,
	type Task,
	type TaskPublisher,
	type TaskRunner,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { harnessRoot } from "../src/core/arch/observe.js";
import { RELAY_ARCH } from "../src/core/arch/relay-arch.generated.js";
import { describeArch } from "../src/core/arch/words.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { RelayArmDriver } from "../src/core/meta/arms/relay-arm.js";
import { armPrompt, repairArm, repairWorktreeDir } from "../src/core/meta/arms/run-arms.js";
import { REPRODUCE_FIRST_INSTRUCTIONS } from "../src/core/meta/arms/strategy.js";
import { readRepoOutcomes } from "../src/core/meta/lessons/outcomes.js";
import { LESSON_SYSTEM_PROMPT } from "../src/core/meta/lessons/propose.js";
import { metaParts, setMetaPart, standInParts } from "../src/core/meta/parts.js";
import {
	type MetaTaskRunnerOptions,
	oneAtATime,
	queueRunnerFor,
	withQueueChecks,
} from "../src/core/meta/queue-runner.js";
import { createRoute, planRoute } from "../src/core/meta/router/route.js";
import { fillPullRequestOutcomes, readOutcomes } from "../src/core/meta/router/store.js";
import { META_ROUTER_ENV, metaRouterEnabled } from "../src/core/meta/router/switch.js";
import { routerRules } from "../src/core/meta/router/table.js";
import {
	META_PARTS,
	META_SWITCH_WORDS,
	metaEnabled,
	metaPartEnabled,
	metaPartsOn,
	metaRunNote,
} from "../src/core/meta/switch.js";
import type { ArmOutcome, ArmSpec, FinishedAttempt, MetaTask, TaskProfile } from "../src/core/meta/types.js";
import { CONTRACT_SYSTEM_PROMPT } from "../src/core/meta/understand/contract.js";
import { UNDERSTAND_ENV, understandEnabled } from "../src/core/meta/understand/switch.js";
import { ACTIONS_NOTE, PICK_SYSTEM_PROMPT, readProof } from "../src/core/meta/verify/index.js";
import { REPRODUCE_JUDGE_SYSTEM_PROMPT, REPRODUCE_SYSTEM_PROMPT } from "../src/core/meta/verify/reproduce.js";
import { REQUIREMENT_CHECK_SYSTEM_PROMPT, REQUIREMENTS_SYSTEM_PROMPT } from "../src/core/meta/verify/requirements.js";
import { CROSS_REVIEW_SYSTEM_PROMPT } from "../src/core/meta/verify/review.js";
import { META_VERIFY_ENV, metaVerifyEnabled } from "../src/core/meta/verify/switch.js";
import { createRealParts } from "../src/core/meta/wire.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { REQUEST_CHECK_SYSTEM_PROMPT } from "../src/core/queue/request-check.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { installFakeHarnesses } from "./fixtures/fake-harnesses.js";
import { archBeforeDecision10 } from "./fixtures/router-table-before-decision-10.js";

describe("one switch for the whole meta-harness (D-103)", () => {
	it("turns every part on, unset or with RELAY_META=1, unless its own variable says off, and changes nothing with RELAY_META=0", () => {
		const rows: Array<[NodeJS.ProcessEnv, { meta: boolean; understand: boolean; router: boolean; verify: boolean }]> =
			[
				// On by default since decision 10 (30 Oct 2026, race by default).
				[{}, { meta: true, understand: true, router: true, verify: true }],
				[{ RELAY_META_VERIFY: "0" }, { meta: true, understand: true, router: true, verify: false }],
				[{ RELAY_META: "1" }, { meta: true, understand: true, router: true, verify: true }],
				[
					{ RELAY_META: "on", RELAY_META_UNDERSTAND: "0" },
					{ meta: true, understand: false, router: true, verify: true },
				],
				[
					{ RELAY_META: "yes", RELAY_META_ROUTER: "off" },
					{ meta: true, understand: true, router: false, verify: true },
				],
				[
					{ RELAY_META: "true", RELAY_META_VERIFY: "no" },
					{ meta: true, understand: true, router: true, verify: false },
				],
				// A word that says neither yes nor no leaves the part to the one switch.
				[
					{ RELAY_META: "1", RELAY_META_VERIFY: "maybe" },
					{ meta: true, understand: true, router: true, verify: true },
				],
				// With the meta-harness off, a part's own variable turns on what it did before, and no queue task changes.
				[
					{ RELAY_META: "0", RELAY_META_UNDERSTAND: "1" },
					{ meta: false, understand: true, router: false, verify: false },
				],
				[
					{ RELAY_META: "0", RELAY_META_ROUTER: "1" },
					{ meta: false, understand: false, router: true, verify: false },
				],
				[{ RELAY_META: "0" }, { meta: false, understand: false, router: false, verify: false }],
			];
		for (const [env, want] of rows) {
			const got = {
				meta: metaEnabled(env),
				understand: understandEnabled(env),
				router: metaRouterEnabled(env),
				verify: metaVerifyEnabled(env),
			};
			expect(got, JSON.stringify(env)).toEqual(want);
		}
		expect(metaPartEnabled("RELAY_META_SOMETHING", true, {})).toBe(true);
		expect(metaPartEnabled("RELAY_META_SOMETHING", true, { RELAY_META_SOMETHING: "0" })).toBe(false);
	});

	it("lists every part in a task's order, each with the variable that can turn it off", () => {
		expect(META_PARTS.map((part) => [part.id, part.decision, part.switch])).toEqual([
			["understand", "D-100", UNDERSTAND_ENV],
			["route", "D-101", META_ROUTER_ENV],
			["run-arms", "D-98", undefined],
			["plan-budget", "D-107", undefined],
			["questions", "D-108", undefined],
			["verify", "D-99", META_VERIFY_ENV],
			["record", "D-101", META_ROUTER_ENV],
			["lessons", "D-109", "RELAY_META_LESSONS"],
		]);
		for (const part of META_PARTS) {
			expect(existsSync(join(harnessRoot(), part.file)), part.file).toBe(true);
		}
		expect(metaPartsOn({ RELAY_META: "1", RELAY_META_ROUTER: "0" })).toEqual({
			understand: true,
			route: false,
			"run-arms": true,
			"plan-budget": true,
			questions: true,
			verify: true,
			record: false,
			lessons: true,
		});
		expect(metaPartsOn({ RELAY_META: "1", RELAY_META_LESSONS: "0" }).lessons).toBe(false);
	});

	it("says in the run's line what the meta-harness does, and which of its parts are off", () => {
		expect(metaRunNote({ RELAY_META: "1" })).toBe(
			"the meta-harness is on (RELAY_META): each task is sized up first, then worked by the attempts that suit it at once, each in its own copy of the repository, and only the attempt its checks prove is kept, with the proof on its pull request; the lessons the person accepts from each task go to every agent",
		);
		expect(metaRunNote({ RELAY_META: "1", RELAY_META_VERIFY: "0", RELAY_META_UNDERSTAND: "0" })).toBe(
			"the meta-harness is on (RELAY_META): each task is worked by the attempts that suit it at once, each in its own copy of the repository, and the first whose change passes the checks is kept; the lessons the person accepts from each task go to every agent; off here: sizing up each task first (RELAY_META_UNDERSTAND); checking every attempt and keeping only a proven one (RELAY_META_VERIFY)",
		);
		expect(metaRunNote({ RELAY_META: "1", RELAY_META_LESSONS: "0" })).toContain(
			"; off here: proposing lessons from each task for every agent (RELAY_META_LESSONS)",
		);
	});

	it("gives the queue its own runner while RELAY_META is off, whatever the parts' variables say", () => {
		const runner: TaskRunner = { run: async () => ({}) };
		const env = { RELAY_META: "0", RELAY_META_UNDERSTAND: "1", RELAY_META_ROUTER: "1", RELAY_META_VERIFY: "1" };
		const off = queueRunnerFor({
			enabled: metaEnabled(env),
			runner,
			meta: () => {
				throw new Error("not while off");
			},
		});
		expect(off.runner).toBe(runner);
		expect(off.meta).toBeUndefined();
	});

	it("leaves a part that is off to the arm runner's stand-in, and makes nothing for it", () => {
		const env = {
			RELAY_META: "1",
			RELAY_META_UNDERSTAND: "0",
			RELAY_META_ROUTER: "0",
			RELAY_META_VERIFY: "0",
			RELAY_META_LESSONS: "0",
		};
		const real = createRealParts({
			agentDir: "/nowhere",
			env,
			services: async () => {
				throw new Error("not while off");
			},
			verifierCall: () => {
				throw new Error("not while off");
			},
		});
		const context = {
			checks: ["npm test"],
			e2b: false,
			queueChecks: async () => [],
			runArms: async () => [],
			real,
		};
		const stand = standInParts(context);
		expect(real.forAttempt(context, stand)).toEqual({});
		const parts = metaParts(context);
		expect(parts.runArms).toBe(context.runArms);
	});

	it("is in relay arch, with every part and the rule", () => {
		expect(RELAY_ARCH.meta).toEqual({
			switch: "RELAY_META",
			words: META_SWITCH_WORDS,
			parts: META_PARTS.map((part) => ({ ...part })),
		});
		const lines = describeArch(RELAY_ARCH, "relay.arch.json").join("\n");
		expect(lines).toContain("Meta-harness (D-98 to D-103)");
		expect(lines).toContain(`  ${META_SWITCH_WORDS}`);
		expect(lines).toContain("  understand (D-100, off with RELAY_META_UNDERSTAND=0): Says what kind of task it is");
		expect(lines).toContain("  run arms (D-98, always, while the meta-harness is on): Works every attempt at once");
		expect(lines).toContain("  record (D-101, off with RELAY_META_ROUTER=0): Writes down what every attempt did");
	});
});

describe("the parts' wiring (D-103)", () => {
	it("lets the queue's own checks stand in where Understand found none that run in a clean machine", () => {
		const notTried: TaskProfile = {
			kind: "bug",
			difficulty: "hard",
			runnable: { ok: false, checks: [], why: "no E2B key is set" },
			reason: "Kind bug.",
		};
		expect(withQueueChecks(notTried, ["npm test"])).toEqual({
			kind: "bug",
			difficulty: "hard",
			runnable: { ok: true, checks: ["npm test"] },
			reason:
				"Kind bug. The queue's own checks still run on every attempt, where the queue checks its tasks: `npm test`.",
		});
		const runs: TaskProfile = { ...notTried, runnable: { ok: true, checks: ["make test"], snapshotId: "snap" } };
		expect(withQueueChecks(runs, ["npm test"])).toBe(runs);
		expect(withQueueChecks(notTried, [])).toBe(notTried);
	});

	it("routes a task with no spend limit with no limit on its arms, rather than with nothing to spend", () => {
		const rules = routerRules(RELAY_ARCH);
		const usable = { usable: true, why: "here" };
		const plan = planRoute({
			task: { ...TASK, budgetUsd: Number.POSITIVE_INFINITY },
			profile: { kind: "bug", difficulty: "hard", runnable: { ok: true, checks: [] }, reason: "" },
			rules,
			minSamples: 5,
			usability: { relay: usable, "claude-code": usable, codex: usable },
		});
		expect(plan.budgetUsd).toBe(Number.POSITIVE_INFINITY);
		expect(plan.arms.map((arm) => [arm.harness, arm.strategy, arm.budgetUsd])).toEqual([
			["claude-code", "direct", Number.POSITIVE_INFINITY],
			["codex", "direct", Number.POSITIVE_INFINITY],
		]);
		expect(plan.reason).toContain("The task has no spend limit, so its attempts have none either.");
	});

	it("starts only the router's first arm for a task worked one attempt at a time, with what every arm could spend", () => {
		const arm = (id: string, harness: ArmSpec["harness"]): ArmSpec => ({
			id,
			harness,
			model: "default",
			strategy: "direct",
			budgetUsd: 4,
			where: "local",
		});
		const two = { arms: [arm("a1", "relay"), arm("a2", "claude-code")], budgetUsd: 10, reason: "Two." };
		expect(oneAtATime(two)).toEqual({
			arms: [{ ...arm("a1", "relay"), budgetUsd: 8 }],
			budgetUsd: 10,
			reason:
				"Two. This task's model works one attempt at a time, so only the first is started, with what both could spend.",
		});
		const one = { arms: [arm("a1", "relay")], budgetUsd: 10, reason: "One." };
		expect(oneAtATime(one)).toBe(one);
	});

	it("is what relay queue run uses: the real parts, and the pull requests' outcomes filled in while the router is on", () => {
		const source = readFileSync(join(harnessRoot(), "packages/coding-agent/src/cli/queue-command.ts"), "utf8");
		expect(source).toMatch(/real: createRealParts\(\{\s+agentDir: getAgentDir\(\),\s+services: sessionServices,/u);
		expect(source).toMatch(/if \(metaRouterEnabled\(\)\) \{\s+try \{\s+await settleWithin\(\s+fillPullOutcomes\(/u);
		expect(source).toContain("if (worked.meta) log(metaRunNote());");
		// With the one switch on and the router's own variable unset, that fill-in runs.
		expect(metaRouterEnabled({ RELAY_META: "1" })).toBe(true);
	});

	it("sends a close Relay attempt back through its runner: its session goes on, told what failed", async () => {
		const root = mkdtempSync(join(tmpdir(), "meta-wire-relay-"));
		try {
			const repo = initRepo(join(root, "repo"));
			const base = git(repo, "rev-parse", "HEAD");
			const requests: RunRequest[] = [];
			const runner: TaskRunner = {
				async run(request) {
					requests.push(request);
					writeFileSync(join(request.cwd, "src", "expiry.js"), request.retry ? FIXED : CLOSE);
					request.onCost?.(0.3);
					return { sessionFile: join(root, "session.jsonl") };
				},
			};
			const queueTask: Task = {
				id: "t0001",
				title: "Sessions expire late",
				brief: "Fix it",
				maxAttempts: 2,
				budgets: { turns: 5, usd: 4 },
			} as Task;
			const relay = new RelayArmDriver({
				request: {
					task: queueTask,
					cwd: repo,
					attempt: 1,
					gates: ["npm test"],
					signal: new AbortController().signal,
				},
				runnerFor: () => runner,
			});
			const arm: ArmSpec = {
				id: "a1",
				harness: "relay",
				model: "default",
				strategy: "direct",
				budgetUsd: 2,
				where: "local",
			};
			const task: MetaTask = { ...TASK, repoDir: repo, baseCommit: base };
			const first = await relay.run({
				task,
				profile: PROFILE,
				arm,
				worktree: repo,
				prompt: "",
				signal: new AbortController().signal,
			});
			const attempt: FinishedAttempt = {
				arm,
				worktree: repo,
				baseCommit: base,
				diff: "diff --git a/src/expiry.js b/src/expiry.js\n",
				steps: first.steps,
				costUsd: first.costUsd,
				durationMs: 1000,
				ending: first.ending,
			};
			const repaired = await repairArm(
				{ drivers: { relay } },
				{
					task,
					profile: PROFILE,
					attempt,
					sendBack:
						"Your change was checked on a clean copy of the repository, and these checks failed:\n\n- `npm test` failed: exit 1",
					budgetUsd: 1.5,
					signal: new AbortController().signal,
				},
			);
			expect(requests).toHaveLength(2);
			const [, again] = requests;
			// The arm's own session, as the queue's next try of a task: told what failed, with the repair's budget.
			expect(again?.task.sessionFile).toBe(join(root, "session.jsonl"));
			expect(again?.attempt).toBe(2);
			expect(again?.task.maxAttempts).toBe(2);
			expect(again?.task.budgets.usd).toBe(1.5);
			expect(again?.retry?.failure).toContain("these checks failed");
			// D-99, amended: the try works in a copy of the attempt, and the session is told where its work is now.
			const copy = `${repo}-repair`;
			expect(again?.retry?.failure).toContain(
				`Your work so far has been copied to ${copy}, and this try works there: change files only in ${copy}, not in ${repo}, where you worked before.`,
			);
			expect(again?.retry?.changedFiles).toEqual(["src/expiry.js"]);
			expect(again?.cwd).toBe(copy);
			expect(repaired.worktree).toBe(copy);
			expect(repaired.costUsd).toBeCloseTo(0.6, 9);
			expect(repaired.diff).toContain("now >= at + 60");
			expect(repaired.ending).toBe("finished");
			// The attempt as it first finished is still there, for the verifier to keep when the repair does worse.
			expect(readFileSync(join(repo, "src", "expiry.js"), "utf8")).toBe(CLOSE);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("asks Claude Code and Codex for one more try with a follow-up prompt in the same copy", () => {
		const arm: ArmSpec = {
			id: "a2",
			harness: "claude-code",
			model: "default",
			strategy: "reproduce-first",
			budgetUsd: 1,
			where: "local",
		};
		const prompt = armPrompt(TASK, PROFILE, arm, "/copy", "Your change was checked, and these checks failed:\n\n- x");
		expect(prompt.startsWith("Here is a task for this repository.")).toBe(true);
		expect(prompt).toContain(
			"You have already worked on this task, and your change is in this copy's working tree. Carry on from it.\n\nYour change was checked, and these checks failed:",
		);
		// The strategy was for the first round; the follow-up is told what failed instead.
		expect(prompt).not.toContain("First write a test");
	});

	it("works the one more try in a copy of the attempt, readied as its first copy was, and puts that first copy back if the try touched it", async () => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "meta-wire-copy-")));
		try {
			const repo = initRepo(join(root, "repo"));
			const base = git(repo, "rev-parse", "HEAD");
			const first = join(root, "arms", "t0001", "a2");
			mkdirSync(join(root, "arms", "t0001"), { recursive: true });
			git(repo, "worktree", "add", "-q", "--detach", first, base);
			// The attempt as it first finished: a changed file, a new one and a deleted one, none of them committed.
			writeFileSync(join(first, "src", "expiry.js"), CLOSE);
			writeFileSync(join(first, "src", "new.js"), "export const added = true;\n");
			rmSync(join(first, "test", "expiry.test.js"));
			const statusBefore = git(first, "status", "--porcelain");
			const readied: string[] = [];
			const lines: string[] = [];
			const driver = {
				async run(input: { worktree: string; prompt: string }) {
					// The try fixes the copy, and strays into the first copy too.
					writeFileSync(join(input.worktree, "src", "expiry.js"), FIXED);
					writeFileSync(join(first, "src", "expiry.js"), "tampered\n");
					writeFileSync(join(first, "stray.txt"), "left behind\n");
					return {
						steps: [{ call: "edit src/expiry.js", output: "done" }],
						costUsd: 0.15,
						ending: "finished" as const,
					};
				},
			};
			const arm: ArmSpec = {
				id: "a2",
				harness: "claude-code",
				model: "default",
				strategy: "direct",
				budgetUsd: 2,
				where: "local",
			};
			const attempt: FinishedAttempt = {
				arm,
				worktree: first,
				baseCommit: base,
				diff: "diff --git a/src/expiry.js b/src/expiry.js\n",
				steps: [{ call: "edit src/expiry.js", output: "done" }],
				costUsd: 0.25,
				durationMs: 1000,
				ending: "finished",
			};
			const task: MetaTask = { ...TASK, repoDir: repo, baseCommit: base };
			const repaired = await repairArm(
				{
					drivers: { "claude-code": driver },
					prepare: async (worktree) => {
						readied.push(worktree);
						return undefined;
					},
					log: (line) => lines.push(line),
				},
				{
					task,
					profile: PROFILE,
					attempt,
					sendBack: "these checks failed:\n\n- x",
					budgetUsd: 1,
					signal: new AbortController().signal,
				},
			);

			const copy = repairWorktreeDir(first);
			expect(copy).toBe(`${first}-repair`);
			expect(repaired.worktree).toBe(copy);
			expect(readied).toEqual([copy]);
			// The copy held the attempt's work, new and deleted files included, and the try's fix is on top.
			expect(readFileSync(join(copy, "src", "new.js"), "utf8")).toBe("export const added = true;\n");
			expect(existsSync(join(copy, "test", "expiry.test.js"))).toBe(false);
			expect(git(copy, "rev-parse", "HEAD")).toBe(base);
			expect(repaired.diff).toContain("+\treturn now >= at + 60;");
			expect(repaired.diff).toContain("new file mode");
			expect(repaired.diff).toContain("deleted file mode");
			expect(repaired.costUsd).toBeCloseTo(0.4, 9);
			expect(repaired.steps).toHaveLength(2);
			// The first copy is as it first finished, its own index untouched.
			expect(readFileSync(join(first, "src", "expiry.js"), "utf8")).toBe(CLOSE);
			expect(existsSync(join(first, "stray.txt"))).toBe(false);
			expect(readFileSync(join(first, "src", "new.js"), "utf8")).toBe("export const added = true;\n");
			expect(git(first, "status", "--porcelain")).toBe(statusBefore);
			expect(lines).toContain(
				"t0001 arm a2's one more try changed its first copy too, which is put back as it first finished",
			);

			// A copy that cannot be readied: no try, and no copy left behind.
			git(repo, "worktree", "remove", "--force", copy);
			await expect(
				repairArm(
					{ drivers: { "claude-code": driver }, prepare: async () => "`npm ci` exited 1" },
					{ task, profile: PROFILE, attempt, sendBack: "x", budgetUsd: 1, signal: new AbortController().signal },
				),
			).rejects.toThrow("readying its copy for one more try failed: `npm ci` exited 1");
			expect(existsSync(copy)).toBe(false);
			expect(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(2);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

// ── End to end ──

const PROVIDER = "faux-wire";
const CALL_USD = 0.01;

const BUGGY = "export function expired(at, now) {\n\treturn now > at + 60;\n}\n";
const FIXED = "export function expired(at, now) {\n\treturn now >= at + 60;\n}\n";
const BROKEN = "export function expired(at, now) {\n\treturn now >= at + 60; // BROKEN\n}\n";
const CLOSE = `${BUGGY}// looked at the comparison\n`;

const REQUEST =
	"fix: sessions expire one second late and crash the dashboard. `expired(at, now)` must be true once exactly 60 seconds have passed: `expired(0, 60)` is true.";

const REPRO_TEST = {
	path: "test/repro.test.js",
	content: 'import { expired } from "../src/expiry.js";\nif (!expired(0, 60)) throw new Error("expected true");\n',
	command: "node test/repro.test.js",
};

const TASK: MetaTask = {
	id: "t0001",
	repoDir: "/r",
	projectKey: "local/repo",
	request: REQUEST,
	baseCommit: "abc",
	budgetUsd: 10,
};

const PROFILE: TaskProfile = {
	kind: "bug",
	difficulty: "hard",
	runnable: { ok: true, checks: ["npm test"] },
	reason: "a hard bug",
};

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initRepo(repo: string): string {
	mkdirSync(join(repo, "src"), { recursive: true });
	mkdirSync(join(repo, "test"));
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	git(repo, "config", "user.name", "Test");
	git(repo, "config", "user.email", "test@example.com");
	git(repo, "config", "commit.gpgsign", "false");
	writeFileSync(join(repo, "src", "expiry.js"), BUGGY);
	writeFileSync(join(repo, "test", "expiry.test.js"), "// the project's own tests\n");
	writeFileSync(join(repo, "package.json"), '{"type": "module", "scripts": {"test": "node test/expiry.test.js"}}\n');
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", "base");
	return repo;
}

/** What the scripted verifier model answers, by the system prompt it is asked with. */
interface Script {
	/** Whether a requirement is met, from what the check shows of the attempt. */
	met?: (user: string) => boolean;
	/** Whether the reviewer would merge a diff. */
	merge?: (diff: string) => boolean;
}

const userText = (context: Context) =>
	context.messages
		.map((message) =>
			message.role === "user"
				? typeof message.content === "string"
					? message.content
					: message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n")
				: "",
		)
		.join("\n");

function answer(script: Script, system: string, user: string): unknown {
	switch (system) {
		case REPRODUCE_SYSTEM_PROMPT:
			return REPRO_TEST;
		case REPRODUCE_JUDGE_SYSTEM_PROMPT:
			return { verdict: "shows the bug", why: "it throws expected true, which is the bug" };
		case REQUIREMENTS_SYSTEM_PROMPT:
			return { requirements: ["`expired(0, 60)` is true", "`expired(at, now)` keeps its signature"] };
		case REQUIREMENT_CHECK_SYSTEM_PROMPT: {
			const count = (user.match(/^\d+\. /gmu) ?? []).length;
			const met = (script.met ?? ((text) => text.includes(">=")))(user);
			// Only the first requirement depends on the change; the second, that the signature stays, always holds.
			return {
				verdicts: Array.from({ length: count }, (_, index) => ({
					n: index + 1,
					verdict: met || index > 0 ? "met" : "not met",
					evidence: met ? "src/expiry.js compares with >=" : "src/expiry.js still compares with >",
				})),
			};
		}
		// D-115: the request check, asked once of every attempt: no stated detail unmet, unless a test says so.
		case REQUEST_CHECK_SYSTEM_PROMPT:
			return { details: [] };
		case CROSS_REVIEW_SYSTEM_PROMPT: {
			const merge = script.merge ?? ((diff) => diff.includes(">=") && !diff.includes("BROKEN"));
			const diffs = [...user.matchAll(/^Attempt ([A-H]):\n<diff>\n([\s\S]*?)\n<\/diff>/gmu)];
			return {
				reviews: diffs.map(([, letter, diff]) => ({
					attempt: letter,
					verdict: merge(diff ?? "") ? "merge" : "do not merge",
					problems: merge(diff ?? "") ? [] : ["The comparison is wrong."],
					compared: "",
				})),
			};
		}
		case PICK_SYSTEM_PROMPT:
			return { pick: "A", confidence: 0.8, reason: "it ran the check and saw it pass" };
		default:
			return "no idea";
	}
}

/** A check machine that reads the commit it is given and answers each command by what its files hold. */
class FakeMachine implements CheckRunner {
	readonly requests: CheckRequest[] = [];

	constructor(private readonly repo: string) {}

	read(head: string, path: string): string | undefined {
		try {
			return execFileSync("git", ["show", `${head}:${path}`], { cwd: this.repo, encoding: "utf8" });
		} catch {
			return undefined;
		}
	}

	async check(request: CheckRequest): Promise<CheckResult> {
		this.requests.push(request);
		const runs: GateRun[] = [];
		for (const command of request.commands.gates) {
			const run = this.run(request.head, command);
			runs.push(run);
			if (run.exitCode !== 0) break;
		}
		return {
			where: LOCAL_CHECKS,
			place: `a clean checkout of commit ${request.head.slice(0, 12)}`,
			report: { passed: runs.every((run) => run.exitCode === 0), runs },
			files: [],
		};
	}

	private run(head: string, command: string): GateRun {
		const source = this.read(head, "src/expiry.js") ?? "";
		const done = (exitCode: number, output: string): GateRun => ({
			command,
			exitCode,
			timedOut: false,
			durationMs: 5,
			output,
		});
		if (command === "npm test")
			return source.includes("BROKEN") ? done(1, "1 failing: syntax") : done(0, "3 passing");
		const file = /^node (\S+)$/u.exec(command)?.[1];
		if (file && this.read(head, file) !== undefined) {
			return source.includes(">=") ? done(0, "ok") : done(1, "Error: expected true\n    at test/repro.test.js:2");
		}
		return done(127, `sh: ${command}: not found`);
	}
}

/** The person's GitHub Actions runner, as the meta run must never use it for an attempt: it only notes what it is asked. */
class RecordingMachine implements CheckRunner {
	readonly requests: CheckRequest[] = [];
	async check(request: CheckRequest): Promise<CheckResult> {
		this.requests.push(request);
		throw new Error("a branch would have been pushed to GitHub for this check");
	}
}

class CapturingPublisher implements TaskPublisher {
	readonly published: Array<{ task: Task; context: PublishContext }> = [];
	async publish(task: Task, context: PublishContext): Promise<PullRequestRef> {
		this.published.push({ task, context });
		return { number: 7, url: "https://github.com/local/repo/pull/7" };
	}
}

describe("a queue run with RELAY_META=1 and fakes everywhere (D-103)", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let queueDir: string;
	let home: string;
	let store: QueueStore;
	let events: RunEventLog;
	let faux: FauxProviderRegistration;
	let registry: ModelRegistry;
	let systems: string[];
	const commands: QueueCommands = { initialize: [], maintenance: [], gates: ["npm test"] };

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "meta-wire-")));
		repo = initRepo(join(root, "repo"));
		agentDir = join(root, "agent");
		home = join(root, "home");
		mkdirSync(home, { recursive: true });
		queueDir = queueDirFor(join(agentDir, "supervisor"), { owner: "local", name: "repo" });
		store = await QueueStore.init(queueDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		events = new RunEventLog(join(root, "run"), "run-1");
		installFakeHarnesses(join(root, "bin"));
		faux = registerFauxProvider({
			provider: PROVIDER,
			models: [{ id: "strong", cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } }],
		});
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey(PROVIDER, "faux-key");
		registry = ModelRegistry.inMemory(auth);
		// Understand's requirements call (E4) resolves the run's routing, which refreshes the registry's catalogue; that
		// would drop the faux provider, which lives outside it, so the catalogue here is what is registered.
		registry.refreshAvailableModels = async () => registry.getAvailable();
		registry.registerProvider(PROVIDER, {
			baseUrl: faux.getModel().baseUrl,
			apiKey: "faux-key",
			api: faux.api,
			models: faux.models.map((model) => ({
				id: model.id,
				name: model.name,
				api: model.api,
				reasoning: model.reasoning,
				input: model.input,
				cost: model.cost,
				contextWindow: model.contextWindow,
				maxTokens: model.maxTokens,
				baseUrl: model.baseUrl,
			})),
		});
		systems = [];
		script({});
	});

	afterEach(() => {
		setMetaPart("route", undefined);
		faux.unregister();
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	function script(answers: Script): void {
		faux.setResponses(
			Array.from(
				{ length: 80 },
				(): FauxResponseFactory => (context) => {
					const system = context.systemPrompt ?? "";
					systems.push(system);
					const reply = answer(answers, system, userText(context));
					const message: AssistantMessage = fauxAssistantMessage(
						typeof reply === "string" ? reply : JSON.stringify(reply),
					);
					return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: CALL_USD } } };
				},
			),
		);
	}

	/** The environment of the run: the one switch, the fake harnesses first on the PATH, and no E2B key. */
	function environment(claude: Record<string, string>): NodeJS.ProcessEnv {
		const env: NodeJS.ProcessEnv = {
			...process.env,
			PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
			HOME: home,
			RELAY_META: "1",
			FAKE_CLAUDE_MODE: "file",
			FAKE_CLAUDE_FILE: "src/expiry.js",
			...claude,
		};
		for (const name of ["E2B_API_KEY", "RELAY_META_UNDERSTAND", "RELAY_META_ROUTER", "RELAY_META_VERIFY"]) {
			delete env[name];
		}
		return env;
	}

	/** A Relay worker, scripted: it writes `content` to src/expiry.js in its copy, or fails without a change. */
	function relayWorker(content: string | undefined): TaskRunner & { requests: RunRequest[] } {
		const requests: RunRequest[] = [];
		return {
			requests,
			async run(request: RunRequest): Promise<RunResult> {
				requests.push(request);
				request.onCost?.(0.2);
				if (content === undefined) return { error: "it could not find where sessions expire" };
				writeFileSync(join(request.cwd, "src", "expiry.js"), content);
				return {};
			},
		};
	}

	async function run(
		env: NodeJS.ProcessEnv,
		worker: TaskRunner,
		extra: Partial<Omit<MetaTaskRunnerOptions, "fallback">> = {},
	) {
		await store.addTask({
			title: "Sessions expire one second late",
			brief: REQUEST,
			budgets: { turns: 5, usd: 10 },
			profile: {
				size: "L",
				risk: "medium",
				kind: "code",
				crossFile: false,
				singleLanguage: true,
				testsExist: true,
			},
		});
		const machine = new FakeMachine(repo);
		const publisher = new CapturingPublisher();
		const lines: string[] = [];
		const model = registry.find(PROVIDER, "strong");
		if (!model) throw new Error("no faux model");
		const plain = relayWorker(FIXED);
		// These runs race the scripted Relay worker against the fake `claude`, as the starting table did before decision
		// 10 (30 Oct 2026). relay.arch's own table no longer starts Relay's arm beside Claude Code, so the real router
		// routes here with that table pinned (`fixtures/router-table-before-decision-10.ts`); every other part is the
		// real one, and the router still finds the fake `claude` on this run's PATH.
		setMetaPart("route", (context) => {
			const route = createRoute({ agentDir, env, arch: archBeforeDecision10(RELAY_ARCH) });
			return (task, profile) => route(task, profile, context.oneAtATime ? { oneAtATime: true } : {});
		});
		const worked = queueRunnerFor({
			enabled: metaEnabled(env),
			runner: plain,
			publisher,
			meta: () => ({
				repo,
				projectKey: "local/repo",
				queueDir,
				commands,
				relayRunner: () => worker,
				checkRunner: machine,
				worktreesDir: join(queueDir, "worktrees"),
				e2b: false,
				env,
				// E8: the fakes read what to do from FAKE_* variables, which the person's allow-list lets through.
				armEnv: ["FAKE_*"],
				switches: env,
				// The person's environment for checks (`relay env`), which the queue's own checks get.
				commandEnv: { SERVICE_URL: "http://localhost:4000" },
				real: createRealParts({
					agentDir,
					env,
					services: async () => ({ settingsManager: SettingsManager.inMemory(), modelRegistry: registry }),
					verifierCall: () => ({ model, registry }),
					log: (line) => lines.push(line),
				}),
				log: (line) => lines.push(line),
				// D-116 (17 Nov 2026): these runs are about attempts at once on hard tasks, so racing is on for them, as
				// `meta.race` turns it on. Before, a hard task's arms always went at once.
				race: true,
				...extra,
			}),
		});
		const summary = await runSupervisor({
			repo,
			store,
			runner: worked.runner,
			commands,
			worktreesDir: join(queueDir, "worktrees"),
			events,
			checkRunner: machine,
			...(worked.publisher ? { publisher: worked.publisher } : {}),
		});
		const logged = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; [key: string]: unknown });
		const [task] = (await store.read()).tasks;
		return { summary, task, machine, publisher, lines, logged, plain, meta: worked.meta };
	}

	function prompts(): Array<{ prompt: string; cwd: string }> {
		const file = join(home, "claude-prompts.jsonl");
		if (!existsSync(file)) return [];
		return readFileSync(file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { prompt: string; cwd: string });
	}

	function outcomes(): ArmOutcome[] {
		return readOutcomes(queueDir);
	}

	it("understands the task, gives a hard bug two arms, keeps the proven one, and puts the proof on the pull request", async () => {
		const worker = relayWorker(BROKEN);
		const result = await run(environment({ FAKE_CLAUDE_TEXT: FIXED }), worker);

		expect(result.summary.verified).toBe(1);
		expect(result.plain.requests).toHaveLength(0);
		// Understand's profile reaches the router: a hard bug, from the planner's size and the request's words.
		const route = result.logged.find((event) => event.type === "meta.route");
		expect(route).toMatchObject({ kind: "bug", difficulty: "hard" });
		expect(String(route?.profile)).toContain("Kind bug:");
		expect(String(route?.profile)).toContain("Difficulty hard: the planner sized it L with medium risk.");
		expect(String(route?.profile)).toContain("no E2B key is set");
		expect(String(route?.profile)).toContain("The queue's own checks still run on every attempt");
		// A hard bug gets two arms: Relay reproducing it first, and the person's Claude Code, which the router found.
		const arms = route?.arms as ArmSpec[];
		expect(arms.map((arm) => [arm.id, arm.harness, arm.strategy, arm.where, arm.budgetUsd])).toEqual([
			["a1", "relay", "reproduce-first", "local", 4],
			["a2", "claude-code", "direct", "local", 4],
		]);
		expect(String(route?.reason)).toMatch(/^A hard bug fix: two attempts at once/u);
		expect(worker.requests[0]?.task.brief).toContain(REPRODUCE_FIRST_INSTRUCTIONS);
		expect(prompts()).toHaveLength(1);
		// The verifier picks the proven one: Claude Code's fix, which passes the queue's checks and the test it wrote.
		const pick = result.logged.find((event) => event.type === "meta.pick");
		expect(pick).toMatchObject({ picked: "a2", repaired: false });
		expect(String(pick?.reason)).toContain(
			"a2 (Claude Code, Sonnet 5.5) is picked: on a clean copy it passes `npm test`, and the test written from the request",
		);
		expect(String(pick?.reason)).toContain("a1 fails `npm test`");
		expect(result.task?.status).toBe("verified");
		expect(git(repo, "show", `${result.task?.commit}:src/expiry.js`)).toBe(FIXED.trimEnd());
		// D-99, amended: the test written from the request is in the change handed over, beside a2's fix.
		expect(git(repo, "show", `${result.task?.commit}:${REPRO_TEST.path}`)).toBe(REPRO_TEST.content.trimEnd());
		// The proof is kept beside the queue for a pull request opened later from this verified attempt (D-102).
		expect(await readProof(queueDir, "t0001", result.task?.attempts ?? 0)).toContain("## Proof");
		// The pull request carries the proof, after the report, and not the shorter "How this change was chosen".
		const published = result.publisher.published[0];
		expect(published?.context.proof).toContain("## Proof");
		const body = pullRequestBody(published?.task as Task, published?.context as PublishContext);
		expect(body).toContain("## Proof");
		expect(body).toContain("### Checks on a clean copy of each attempt");
		expect(body).toContain("a2 Claude Code (picked)");
		expect(body).toContain("node test/repro.test.js");
		expect(body).toContain("It is added to the change handed over, beside the picked attempt's work.");
		expect(body).not.toContain("How this change was chosen");
		expect(body.indexOf("## Proof")).toBeLessThan(body.indexOf("Opened by `relay queue`"));
		// D-98's amendment: each arm in a row, said once on the pull request (the proof's), and on the task's report.
		expect(body).toContain("| Attempt | Harness | Model | How it worked | Where | Ended | Cost | Time |");
		expect(body).toMatch(
			/\| a2 \(picked\) \| Claude Code \| Sonnet 5\.5 \| straight to the change \| this machine \| finished \|/u,
		);
		expect(body).not.toContain("### Attempts at once");
		const committed = git(repo, "show", `${result.task?.branch}:${result.task?.reportPath}`);
		expect(committed).toContain("### Attempts at once");
		expect(committed).toMatch(/\| a1 \| Relay \| .+ \| test first \| this machine \|/u);
		// The verifier checked each attempt on the queue's check machine, with the person's environment for checks.
		const verifierChecks = result.machine.requests.filter((request) => request.task.id !== "t0001");
		expect(verifierChecks.length).toBeGreaterThanOrEqual(3);
		expect(verifierChecks.every((request) => request.env?.SERVICE_URL === "http://localhost:4000")).toBe(true);
		// The rules were sure of the kind and difficulty, so Understand's one call was the task's requirements (E4); the
		// scripted model wrote none, so the verifier wrote its own, and every other call was the verifier's.
		expect(systems[0]).toBe(CONTRACT_SYSTEM_PROMPT);
		expect(systems[1]).toBe(REPRODUCE_SYSTEM_PROMPT);
		// One arm outcome line per arm, picked or not, beside the repository's queue.
		const lines = outcomes();
		expect(
			lines.map((line) => [line.armId, line.arm.harness, line.kind, line.difficulty, line.verified, line.picked]),
		).toEqual([
			["a1", "relay", "bug", "hard", false, false],
			["a2", "claude-code", "bug", "hard", true, true],
		]);
		expect(lines[1]?.costUsd).toBeCloseTo(0.25, 9);
		// The model Claude Code's own stream said it ran on, not the arm's "default" (amended 29 Oct 2026).
		expect(lines[1]?.arm.model).toBe("anthropic/claude-sonnet-5-5");
		// What every arm and the verifier spent is the attempt's.
		const verifierUsd = systems.length * CALL_USD;
		expect(result.task?.history[0]?.costUsd).toBeCloseTo(0.2 + 0.25 + verifierUsd, 6);
		expect(result.lines).toContain("t0001 understood: bug, hard, no clean checks");
		// D-109: with lessons on (RELAY_META=1), the repository's own outcomes, one line per agent, stay in its .relay/,
		// and the verifier's model was asked for a lesson from what the checks caught on Relay's attempt.
		expect(readRepoOutcomes(repo).map((line) => [line.agent, line.outcome, line.picked])).toEqual([
			["relay", "not proven", false],
			["claude", "proven", true],
		]);
		expect(systems).toContain(LESSON_SYSTEM_PROMPT);
		// The pull request's outcome, once final, is filled in on the run that opened it.
		const now = Date.now();
		const filled = fillPullRequestOutcomes({
			queueDir,
			tasks: [{ id: "t0001", pullRequest: result.task?.pullRequest }],
			pulls: { "7": { outcome: "merged", at: now - 20 * 86_400_000, watchUntil: now - 6 * 86_400_000 } },
			now,
		});
		expect(filled).toEqual([{ taskId: "t0001", number: 7, outcome: "merged" }]);
		// Appended, never changed in place: the run's two lines again, with what became of the pull request.
		expect(
			readFileSync(join(queueDir, "meta", "arm-outcomes.jsonl"), "utf8")
				.trim()
				.split("\n"),
		).toHaveLength(4);
		expect(outcomes().map((line) => [line.armId, line.picked, line.pullRequest])).toEqual([
			["a1", false, "merged"],
			["a2", true, "merged"],
		]);
	});

	it("sends a close attempt back once when nothing passes, and keeps it when it then passes", async () => {
		// Only the test written from the request fails it: one failure, as relay.arch allows one repair for (30 Oct 2026).
		script({ merge: () => true, met: () => true });
		const worker = relayWorker(undefined);
		const result = await run(environment({ FAKE_CLAUDE_TEXT: CLOSE, FAKE_CLAUDE_FOLLOW_UP_TEXT: FIXED }), worker);

		expect(result.summary.verified).toBe(1);
		// Claude Code's first change passes the queue's checks but not the test written from the request: close, so it gets one more try in a copy of its own copy, told what failed, and its fix
		// then passes everything.
		const asked = prompts();
		expect(asked).toHaveLength(2);
		expect(asked[1]?.cwd).toBe(`${asked[0]?.cwd}-repair`);
		expect(asked[1]?.prompt).toContain(
			"You have already worked on this task, and your change is in this copy's working tree. Carry on from it.",
		);
		expect(asked[1]?.prompt).toContain(
			"Your change was checked on a clean copy of the repository, and these checks failed:",
		);
		expect(asked[1]?.prompt).toContain("the test written from the request");
		const pick = result.logged.find((event) => event.type === "meta.pick");
		expect(pick).toMatchObject({ picked: "a2", repaired: true });
		expect(String(pick?.reason)).toContain(
			"so it was given the failures and one more try, after which it fails no check.",
		);
		expect(
			result.lines.some((line) =>
				line.startsWith("t0001 arm a2 (Claude Code, its own model) had one more try: finished"),
			),
		).toBe(true);
		expect(git(repo, "show", `${result.task?.commit}:src/expiry.js`)).toBe(FIXED.trimEnd());
		const body = pullRequestBody(
			result.publisher.published[0]?.task as Task,
			result.publisher.published[0]?.context as PublishContext,
		);
		expect(body).toContain("## Proof");
		expect(body).toContain("one more try");
		// Its outcome line counts both rounds; the Relay arm's failure is recorded too.
		const lines = outcomes();
		expect(lines.map((line) => [line.armId, line.ending, line.verified, line.picked])).toEqual([
			["a1", "failed", false, false],
			["a2", "finished", true, true],
		]);
		expect(lines[1]?.costUsd).toBeCloseTo(0.5, 9);
		expect(result.task?.history[0]?.costUsd).toBeCloseTo(0.2 + 0.5 + systems.length * CALL_USD, 6);
		// Both copies are gone once the attempt is over, and git keeps no note of them.
		expect(existsSync(asked[0]?.cwd ?? "")).toBe(false);
		expect(existsSync(asked[1]?.cwd ?? "")).toBe(false);
		expect(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(1);
	});

	it("never checks an attempt on the person's GitHub Actions workflow: the verifier's checks run in a clean checkout here, and say why", async () => {
		const actions = new RecordingMachine();
		const result = await run(environment({ FAKE_CLAUDE_TEXT: FIXED }), relayWorker(BROKEN), {
			checkRunner: actions,
			ownRunner: { kind: "github_actions", used: true },
		});

		expect(result.summary.verified).toBe(1);
		// Nothing of the meta run reached the workflow, so no branch was pushed for an attempt.
		expect(actions.requests).toEqual([]);
		const pick = result.logged.find((event) => event.type === "meta.pick");
		expect(pick).toMatchObject({ picked: "a2" });
		expect(String(pick?.reason)).toContain(ACTIONS_NOTE);
		// The checks ran for real in clean checkouts beside the queue's worktrees.
		expect(String(pick?.reason)).toContain("on a clean copy it passes `npm test`");
	});

	it("keeps the stand-in's checks off GitHub Actions too, while the verifier is off", async () => {
		const actions = new RecordingMachine();
		const env = environment({ FAKE_CLAUDE_TEXT: FIXED });
		env.RELAY_META_VERIFY = "0";
		const result = await run(env, relayWorker(BROKEN), {
			checkRunner: actions,
			ownRunner: { kind: "github_actions", used: true },
		});

		expect(result.summary.verified).toBe(1);
		expect(actions.requests).toEqual([]);
		expect(result.logged.find((event) => event.type === "meta.pick")).toMatchObject({ picked: "a1" });
	});

	it("keeps the arm as it first finished for a later run while its repair works in a copy, and forgets it once the repair stands", async () => {
		const kept = () => join(queueDir, "meta", "arms", "t0001", "a1.json");
		const seen: { duringRepair?: string; afterPick?: boolean } = {};
		setMetaPart("verify", (context) => async (_task, _profile, attempts) => {
			const first = attempts.find((attempt) => attempt.arm.id === "a1") as FinishedAttempt;
			const failed = { name: "`npm test`", kind: "project" as const, passed: false, detail: "exit 1" };
			const next = await context.repair?.(first, [failed], { budgetUsd: 1 });
			if (!next) throw new Error("no repair");
			// D-98's resume: what was kept of a1 is still a1 as it first finished, in its first copy.
			seen.duringRepair = (
				JSON.parse(readFileSync(kept(), "utf8")) as { saved: { attempt: FinishedAttempt } }
			).saved.attempt.worktree;
			const spent = next.costUsd - first.costUsd;
			return {
				picked: "a2",
				checks: {},
				repaired: false,
				reason: "a2 is kept; a1's one more try stands but is not picked",
				costUsd: 0.05 + spent,
				repairTry: { armId: "a1", attempt: next, stands: true, costUsd: spent },
			};
		});
		setMetaPart("record", () => async () => {
			seen.afterPick = existsSync(kept());
		});
		try {
			const result = await run(environment({ FAKE_CLAUDE_TEXT: FIXED }), relayWorker(BROKEN));
			expect(result.summary.verified).toBe(1);
			expect(seen.duringRepair).toBe(join(queueDir, "meta", "arms", "t0001", "a1"));
			// The repair stood, so the first copy is gone and a later run would not go on with it.
			expect(seen.afterPick).toBe(false);
			expect(existsSync(join(queueDir, "meta", "arms", "t0001"))).toBe(false);
		} finally {
			setMetaPart("verify", undefined);
			setMetaPart("record", undefined);
		}
	});

	it("counts the one repair try once when its attempt is not handed over, and removes the copy that lost at once", async () => {
		let copy = "";
		const recorded: { attempts: FinishedAttempt[]; copyThere: boolean; firstThere: boolean }[] = [];
		setMetaPart("verify", (context) => async (_task, _profile, attempts) => {
			const first = attempts.find((attempt) => attempt.arm.harness === "relay") as FinishedAttempt;
			const failed = { name: "`npm test`", kind: "project" as const, passed: false, detail: "exit 1" };
			const next = await context.repair?.(first, [failed], { budgetUsd: 1 });
			if (!next) throw new Error("no repair");
			copy = next.worktree;
			const spent = next.costUsd - first.costUsd;
			return {
				picked: "a2",
				checks: {},
				repaired: false,
				reason: "a2 is kept; a1's one more try did no better",
				// Verifying's own 0.05, and the repair, which no attempt handed over holds.
				costUsd: 0.05 + spent,
				repairTry: { armId: first.arm.id, attempt: next, stands: false, costUsd: spent },
			};
		});
		setMetaPart("record", () => async (_task, _profile, attempts) => {
			const first = attempts.find((attempt) => attempt.arm.id === "a1");
			recorded.push({
				attempts,
				copyThere: existsSync(copy),
				firstThere: first !== undefined && existsSync(first.worktree),
			});
		});
		try {
			const worker = relayWorker(BROKEN);
			const result = await run(environment({ FAKE_CLAUDE_TEXT: FIXED }), worker);

			expect(result.summary.verified).toBe(1);
			expect(worker.requests).toHaveLength(2);
			expect(copy.endsWith("-repair")).toBe(true);
			expect(worker.requests[1]?.cwd).toBe(copy);
			// a1's two rounds (0.20 each), a2's 0.25, the verifier's 0.05 and Understand's requirements call (0.01, E4):
			// the repair once, though the pick holds it.
			expect(result.task?.history[0]?.costUsd).toBeCloseTo(0.2 + 0.2 + 0.25 + 0.05 + 0.01, 9);
			// By the time the attempts are written down, the copy that lost is gone and the first stands, as recorded.
			expect(recorded).toHaveLength(1);
			expect(recorded[0]?.copyThere).toBe(false);
			expect(recorded[0]?.firstThere).toBe(true);
			expect(recorded[0]?.attempts.find((attempt) => attempt.arm.id === "a1")?.costUsd).toBeCloseTo(0.2, 9);
		} finally {
			setMetaPart("verify", undefined);
			setMetaPart("record", undefined);
		}
	});
});
