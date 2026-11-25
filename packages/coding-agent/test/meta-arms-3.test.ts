/**
 * D-98 and D-103, amended in round 3 (25 Oct 2026): the gaps between the founder's system design and the arm runner.
 *
 * 1. Every arm and every check starts from the same runnable snapshot (D-100): an arm in E2B and the verifier's E2B
 *    checks from the snapshot, an arm's copy here with its setup, and the queue's own way, saying why, when the
 *    snapshot is missing or out of date.
 * 2. An arm still working when another attempt is proven is stopped: each attempt checked as its arm ends, the others
 *    ended `superseded` for the router, what they spent counted.
 * 3. Nothing proven after the repair try: the closest attempt's work kept on a local branch and as a patch, said in one
 *    plain sentence, the other copies removed.
 * 4. Limits across tasks: one pool of E2B machines for every Relay process on this machine, and one of model calls for
 *    each provider, that one who finds no slot free waits for.
 *
 * Against the fake E2B (`fixtures/fake-e2b.ts`), scripted Relay workers and the real supervisor. Nothing here reaches
 * a model, E2B or GitHub.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type CheckRequest,
	type CheckResult,
	type QueueCommands,
	QueueStore,
	RunEventLog,
	type RunRequest,
	type RunResult,
	runSupervisor,
	type TaskRunner,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RELAY_ARCH } from "../src/core/arch/relay-arch.generated.js";
import { describeArch } from "../src/core/arch/words.js";
import { keepBestAttempt } from "../src/core/meta/arms/kept.js";
import { ModelProxyHost } from "../src/core/meta/arms/model-proxy.js";
import { RelayArmDriver } from "../src/core/meta/arms/relay-arm.js";
import { type ArmDriver, createRunArms } from "../src/core/meta/arms/run-arms.js";
import { armStartFor, armStartLine } from "../src/core/meta/arms/start.js";
import { armRows } from "../src/core/meta/arms/table.js";
import { machinePool, providerPools } from "../src/core/meta/limits.js";
import { setMetaPart, standInVerify } from "../src/core/meta/parts.js";
import { type MetaTaskRunnerOptions, queueRunnerFor } from "../src/core/meta/queue-runner.js";
import { runsOf } from "../src/core/meta/router/learn.js";
import type { ArmOutcome, ArmSpec, FinishedAttempt, MetaTask, TaskProfile } from "../src/core/meta/types.js";
import { setupFingerprint } from "../src/core/meta/understand/recipe.js";
import { SNAPSHOT_RECIPE, type SnapshotRecord, writeSnapshotRecord } from "../src/core/meta/understand/snapshot.js";
import { checkTask } from "../src/core/meta/verify/machine.js";
import { SandboxCheckRunner } from "../src/core/sandbox/check-runner.js";
import { E2BApi } from "../src/core/sandbox/e2b-api.js";
import { DirectSandboxControl } from "../src/core/sandbox/e2b-control.js";
import { E2BTasks } from "../src/core/sandbox/e2b-tasks.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { SlotPool } from "../src/utils/slot-pool.js";
import { FAKE_E2B_API, FAKE_E2B_KEY, FakeE2BCloud, removeFakeCloud } from "./fixtures/fake-e2b.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function initRepo(repo: string, files: Record<string, string> = { "README.md": "base\n" }): void {
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	git(repo, "config", "user.name", "Test");
	git(repo, "config", "user.email", "test@example.com");
	git(repo, "config", "commit.gpgsign", "false");
	for (const [path, content] of Object.entries(files)) writeFileSync(join(repo, path), content);
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", "base");
}

/** A runnable snapshot's record, as Understand keeps it beside the queue (D-100). */
async function snapshotRecord(
	repo: string,
	commit: string,
	extra: Partial<SnapshotRecord> = {},
): Promise<SnapshotRecord> {
	return {
		version: 1,
		recipe: SNAPSHOT_RECIPE,
		at: new Date(0).toISOString(),
		commit,
		ok: true,
		systemPackages: [],
		setup: ["npm ci"],
		checks: ["npm test"],
		leftOut: [],
		from: "blueprint",
		read: ".relay/blueprint.yaml",
		files: await setupFingerprint(repo, commit),
		repaired: false,
		tries: [],
		costUsd: 0,
		sandboxes: "own",
		...extra,
	};
}

function profileWith(runnable: TaskProfile["runnable"]): TaskProfile {
	return { kind: "other", difficulty: "medium", runnable, reason: "a test" };
}

describe("every arm starts from the same runnable snapshot (round 3)", () => {
	let root: string;
	let repo: string;
	let queueDir: string;
	let commit: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "meta-start-"));
		repo = join(root, "repo");
		queueDir = join(root, "queue");
		initRepo(repo, { "README.md": "base\n", "package.json": '{"name":"x"}\n', "package-lock.json": "{}\n" });
		commit = git(repo, "rev-parse", "HEAD");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	it("starts every arm from the snapshot while it is current for the attempt's commit", async () => {
		writeSnapshotRecord(queueDir, await snapshotRecord(repo, commit, { snapshotId: "snap-1" }));
		const profile = profileWith({ ok: true, checks: ["npm test"], snapshotId: "snap-1", setup: ["npm ci"] });
		const start = await armStartFor({ profile, queueDir, repo, baseCommit: commit });
		expect(start).toMatchObject({ snapshotId: "snap-1", setup: ["npm ci"], profile });
		expect(start.why).toBeUndefined();
		expect(armStartLine("t0001", start)).toBe(
			"t0001's attempts start from the same runnable snapshot: in E2B from the repository's runnable snapshot snap-1, and on this machine with its setup (`npm ci`)",
		);
	});

	it("starts them as the queue readies a task, saying why, when the snapshot is out of date or missing", async () => {
		writeSnapshotRecord(queueDir, await snapshotRecord(repo, commit, { snapshotId: "snap-1" }));
		writeFileSync(join(repo, "package-lock.json"), '{"lockfileVersion":3}\n');
		git(repo, "commit", "-q", "-am", "new lock");
		const later = git(repo, "rev-parse", "HEAD");
		const profile = profileWith({ ok: true, checks: ["npm test"], snapshotId: "snap-1", setup: ["npm ci"] });
		const stale = await armStartFor({ profile, queueDir, repo, baseCommit: later });
		expect(stale.snapshotId).toBeUndefined();
		expect(stale.setup).toBeUndefined();
		expect(stale.profile.runnable).toEqual({ ok: true, checks: ["npm test"] });
		expect(stale.why).toContain(`made at commit ${commit.slice(0, 12)} and is out of date for this attempt`);
		expect(stale.why).toContain("package-lock.json");
		// The record names another snapshot than the one the attempt was planned with (a kept plan, D-98).
		const moved = await armStartFor({
			profile: profileWith({ ok: true, checks: ["npm test"], snapshotId: "snap-0" }),
			queueDir,
			repo,
			baseCommit: commit,
		});
		expect(moved.why).toBe(
			"the snapshot this attempt was planned with (snap-0) is no longer the repository's (it is snap-1 now)",
		);
		// No snapshot at all: Understand off, or not runnable.
		const none = await armStartFor({
			profile: profileWith({ ok: false, checks: [], why: "no E2B key is set" }),
			queueDir,
			repo,
			baseCommit: commit,
		});
		expect(none.why).toBe("there is no runnable snapshot of this repository to start from (no E2B key is set)");
		expect(armStartLine("t0001", none)).toBe(
			"t0001's attempts start as the queue readies a task: there is no runnable snapshot of this repository to start from (no E2B key is set)",
		);
	});

	it("tells a Relay arm's runner the snapshot from the arm's profile", async () => {
		const seen: Array<{ snapshotId?: string } | undefined> = [];
		const worker: TaskRunner = { run: async () => ({}) };
		const request = { task: { id: "t0001" }, cwd: root, attempt: 1, gates: [], signal: new AbortController().signal };
		const driver = new RelayArmDriver({
			request: request as unknown as RunRequest,
			runnerFor: (_arm, runnable) => {
				seen.push(runnable);
				return worker;
			},
		});
		const arm: ArmSpec = {
			id: "a1",
			harness: "relay",
			model: "default",
			strategy: "direct",
			budgetUsd: 1,
			where: "e2b",
		};
		const task: MetaTask = {
			id: "t0001",
			repoDir: repo,
			projectKey: "local/repo",
			request: "Do it",
			baseCommit: commit,
			budgetUsd: 1,
		};
		await driver
			.run({
				task,
				profile: profileWith({ ok: true, checks: [], snapshotId: "snap-9" }),
				arm,
				worktree: root,
				prompt: "",
				signal: new AbortController().signal,
			})
			.catch(() => undefined);
		expect(seen[0]?.snapshotId).toBe("snap-9");
	});
});

describe("an arm's sandbox and the verifier's checks in E2B from the snapshot (round 3)", () => {
	let root: string;
	let repo: string;
	let worktree: string;
	let agentDir: string;
	let cloud: FakeE2BCloud;
	let tasks: E2BTasks;
	let api: E2BApi;
	let lines: string[];
	let commit: string;
	const KERNEL = { identity: "sha256:test-runtime", tarball: async () => new TextEncoder().encode("runtime") };
	const SNAPSHOT_SETUP: QueueCommands = { initialize: ["echo ready > setup-done.txt"], maintenance: [], gates: [] };

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "meta-snap-"));
		repo = join(root, "repo");
		initRepo(repo);
		commit = git(repo, "rev-parse", "HEAD");
		worktree = join(root, "queue", "worktrees", "t0001");
		git(repo, "worktree", "add", "-q", "-b", "relay/t0001", worktree, "main");
		cloud = new FakeE2BCloud(join(root, "cloud"));
		agentDir = join(root, "agent");
		mkdirSync(agentDir);
		api = new E2BApi({ key: FAKE_E2B_KEY, baseUrl: FAKE_E2B_API, fetch: cloud.fetch });
		lines = [];
		tasks = new E2BTasks({
			repo,
			repoKey: "repo-key",
			queueDir: join(root, "queue"),
			agentDir,
			commands: { initialize: [], maintenance: [], gates: [] },
			secrets: [],
			api,
			kernel: KERNEL,
			fetch: cloud.fetch,
			log: (line) => lines.push(line),
		});
	});

	afterEach(() => {
		cloud.stopAll();
		removeFakeCloud(root);
	});

	/** A snapshot with the setup done, kept with the templates as Understand keeps its own (D-100). */
	async function makeSnapshot(withRuntime = true): Promise<string> {
		const runner = withRuntime
			? tasks.checks
			: new SandboxCheckRunner({
					repo,
					worktreesDir: join(root, "queue", "worktrees"),
					repoKey: "repo-key",
					broker: new DirectSandboxControl({ api, stateDir: join(agentDir, "e2b") }),
					secrets: [],
					fetch: cloud.fetch,
				});
		const template = await runner.templateFor({ head: commit, commands: SNAPSHOT_SETUP, timeoutMs: 60_000 });
		return template.snapshotId;
	}

	function created(): string[] {
		return cloud.apiCalls
			.filter((call) => call.method === "POST" && call.path === "/sandboxes")
			.map((call) => String((call.body as Record<string, unknown>).templateID));
	}

	it("starts an arm's sandbox from the snapshot, its setup already done, without building the queue's template", async () => {
		const snapshotId = await makeSnapshot();
		const before = created().length;
		const sandbox = await tasks.openAt({
			worktree,
			taskId: "t0001-a1",
			signal: new AbortController().signal,
			snapshotId,
		});
		try {
			expect(created().slice(before)).toEqual([snapshotId]);
			const fake = cloud.sandboxes.get(sandbox.id);
			expect(fake && existsSync(cloud.local(fake, "/home/user/repo/setup-done.txt"))).toBe(true);
			expect(lines).toContain(`t0001-a1's sandbox started from the repository's snapshot ${snapshotId}`);
		} finally {
			await sandbox.close();
		}
	});

	it("falls back to the queue's own template, saying why, when the snapshot is gone, lost in E2B or has no runtime", async () => {
		const gone = await tasks.openAt({
			worktree,
			taskId: "t0001-a1",
			signal: new AbortController().signal,
			snapshotId: "snap-x",
		});
		await gone.close();
		expect(lines).toContain(
			"t0001-a1's sandbox starts from the queue's own template: the repository's snapshot snap-x is no longer kept on this machine",
		);
		expect(created().at(-1)).not.toBe("snap-x");

		const lost = await makeSnapshot();
		cloud.snapshots.delete(lost);
		const fromQueue = await tasks.openAt({
			worktree,
			taskId: "t0001-a2",
			signal: new AbortController().signal,
			snapshotId: lost,
		});
		await fromQueue.close();
		expect(
			lines.some((line) =>
				line.startsWith(
					`t0001-a2's sandbox starts from the queue's own template: the repository's snapshot ${lost} cannot be used, as E2B could not start a sandbox from it`,
				),
			),
		).toBe(true);

		const bare = await makeSnapshot(false);
		const withoutRuntime = await tasks.openAt({
			worktree,
			taskId: "t0001-a3",
			signal: new AbortController().signal,
			snapshotId: bare,
		});
		await withoutRuntime.close();
		expect(lines).toContain(
			`t0001-a3's sandbox starts from the queue's own template: the repository's snapshot ${bare} cannot be used, as it has no Relay Python runtime, which an arm in E2B runs on (it was made while the runtime could not be read)`,
		);
		// Every sandbox it started is gone again.
		expect([...cloud.sandboxes.values()].every((each) => each.killed)).toBe(true);
	});

	it("runs the verifier's checks in sandboxes from the snapshot, and as the queue's run them once it is gone", async () => {
		const snapshotId = await makeSnapshot();
		const request: CheckRequest = {
			task: checkTask("t0001", "a1-checks"),
			attempt: 1,
			head: commit,
			base: commit,
			// The queue's own way would run this `initialize` first, and fail; from the snapshot its setup is done.
			commands: { initialize: ["exit 1"], maintenance: [], gates: ["test -f setup-done.txt"] },
			timeoutMs: 60_000,
		};
		const machine = tasks.checksFrom(snapshotId);
		const result: CheckResult = await machine.check(request);
		expect(result.report.passed).toBe(true);
		expect(result.sandbox?.template).toBe(snapshotId);
		expect(created().at(-1)).toBe(snapshotId);
		// Gone from the templates kept here: the queue's own way, said once.
		const gone = tasks.checksFrom("snap-x");
		const fallback = await gone.check(request);
		await gone.check(request);
		expect(fallback.sandbox?.template).not.toBe("snap-x");
		expect(
			lines.filter(
				(line) =>
					line ===
					"checks start from the queue's own template: the repository's snapshot snap-x is no longer kept on this machine",
			),
		).toHaveLength(1);
	});
});

describe("a queue run whose repository has a runnable snapshot (round 3)", () => {
	let root: string;
	let repo: string;
	let stateDir: string;
	let worktreesDir: string;
	let store: QueueStore;
	let events: RunEventLog;
	const gate = 'test "$(cat answer.txt)" = 42';
	const commands: QueueCommands = {
		initialize: ["touch from-initialize.txt"],
		maintenance: [],
		gates: [gate],
	};
	const SETUP = "touch from-snapshot.txt";

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "meta-start-q-"));
		repo = join(root, "repo");
		stateDir = join(root, "state");
		worktreesDir = join(stateDir, "worktrees");
		// What setting a copy up leaves is ignored, as installs are, so the task's own worktree never carries it.
		initRepo(repo, { "README.md": "base\n", ".gitignore": "from-*.txt\n" });
		store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		events = new RunEventLog(join(root, "run"), "run-1");
	});

	afterEach(() => {
		setMetaPart("understand", undefined);
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	/** A Relay worker that says how its copy was set up, and writes 42. */
	class SetupWorker implements TaskRunner {
		readonly seen: Array<{ snapshot: boolean; initialize: boolean }> = [];
		async run(request: RunRequest): Promise<RunResult> {
			this.seen.push({
				snapshot: existsSync(join(request.cwd, "from-snapshot.txt")),
				initialize: existsSync(join(request.cwd, "from-initialize.txt")),
			});
			writeFileSync(join(request.cwd, "answer.txt"), "42\n");
			request.onCost?.(0.1);
			return {};
		}
	}

	async function run(
		record: Partial<SnapshotRecord> | undefined,
		extra: Partial<MetaTaskRunnerOptions> = {},
	): Promise<{ worker: SetupWorker; lines: string[]; starts: Array<{ snapshotId?: string } | undefined> }> {
		const commit = git(repo, "rev-parse", "HEAD");
		if (record) writeSnapshotRecord(stateDir, await snapshotRecord(repo, commit, { setup: [SETUP], ...record }));
		setMetaPart("understand", () => async () => ({
			kind: "other",
			difficulty: "medium",
			runnable: {
				ok: true,
				checks: [gate],
				setup: [SETUP],
				...(record?.snapshotId ? { snapshotId: record.snapshotId } : {}),
			},
			reason: "a test",
		}));
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3, usd: 2 } });
		const worker = new SetupWorker();
		const lines: string[] = [];
		const starts: Array<{ snapshotId?: string } | undefined> = [];
		const worked = queueRunnerFor({
			enabled: true,
			runner: new SetupWorker(),
			meta: () => ({
				repo,
				projectKey: "local/repo",
				queueDir: stateDir,
				commands,
				relayRunner: (_arm, _since, start) => {
					starts.push(start);
					return worker;
				},
				worktreesDir,
				e2b: false,
				log: (line) => lines.push(line),
				...extra,
			}),
		});
		const summary = await runSupervisor({ repo, store, runner: worked.runner, commands, worktreesDir, events });
		expect(summary.verified).toBe(1);
		return { worker, lines, starts };
	}

	it("sets an arm's copy here up with the snapshot's setup, not the blueprint's initialize, and says so", async () => {
		const { worker, lines } = await run({});
		expect(worker.seen).toEqual([{ snapshot: true, initialize: false }]);
		expect(lines).toContain(
			"t0001's attempts start from the same runnable snapshot: on this machine with its setup (`touch from-snapshot.txt`)",
		);
	});

	it("sets it up as the queue does, saying why, when the snapshot's record is out of date", async () => {
		const { worker, lines } = await run({ files: { "package-lock.json": "an older lock" } });
		expect(worker.seen).toEqual([{ snapshot: false, initialize: true }]);
		expect(
			lines.some(
				(line) =>
					line.startsWith(
						"t0001's attempts start as the queue readies a task: the runnable snapshot was made at commit",
					) && line.includes("package-lock.json"),
			),
		).toBe(true);
	});

	it("starts an arm in E2B and the verifier's checks from the snapshot", async () => {
		const checkedFrom: string[] = [];
		const { starts } = await run(
			{ snapshotId: "snap-7" },
			{
				e2b: true,
				snapshotChecks: (snapshotId) => ({
					check: async (request) => {
						checkedFrom.push(snapshotId);
						const passed = existsSync(join(repo, ".git")) && request.commands.gates.length > 0;
						return {
							where: "sandbox sbx-1",
							place: `a fresh sandbox from ${snapshotId}`,
							report: {
								passed,
								runs: request.commands.gates.map((command) => ({
									command,
									exitCode: 0,
									timedOut: false,
									durationMs: 1,
									output: "",
								})),
							},
							files: [],
						};
					},
				}),
			},
		);
		expect(starts).toEqual([{ snapshotId: "snap-7" }]);
		expect(checkedFrom).toEqual(["snap-7"]);
	});

	it("leaves an arm's copy and checks as they were once the snapshot's record is gone", async () => {
		const { worker, lines, starts } = await run(undefined);
		expect(worker.seen).toEqual([{ snapshot: false, initialize: true }]);
		expect(starts).toEqual([undefined]);
		expect(lines.some((line) => line.startsWith("t0001's attempts start as the queue readies a task:"))).toBe(true);
		expect(readFileSync(join(stateDir, "queue.json"), "utf8")).toContain('"verified"');
	});
});

describe("an arm still working when another attempt is proven is stopped (round 3)", () => {
	let root: string;
	let repo: string;
	let commit: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "meta-early-"));
		repo = join(root, "repo");
		initRepo(repo);
		commit = git(repo, "rev-parse", "HEAD");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	function armSpec(id: string, extra: Partial<ArmSpec> = {}): ArmSpec {
		return { id, harness: "relay", model: "default", strategy: "direct", budgetUsd: 1, where: "local", ...extra };
	}

	it("tells the watch each attempt as its arm ends, and ends an arm the proof stopped superseded", async () => {
		const stop = new AbortController();
		const ended: string[] = [];
		const driver: ArmDriver = {
			run: async (input) => {
				if (input.arm.id === "a1") {
					writeFileSync(join(input.worktree, "a1.txt"), "done\n");
					return { steps: [], costUsd: 0.2, ending: "finished" };
				}
				writeFileSync(join(input.worktree, "a2.txt"), "half\n");
				// A harness that stops when it is told to, as Claude Code, Codex and Relay's worker do.
				await new Promise<void>((resolve) =>
					input.signal.addEventListener("abort", () => resolve(), { once: true }),
				);
				return {
					steps: [],
					costUsd: 0.05,
					ending: "timed-out",
					error: "the task was stopped before this arm finished",
				};
			},
		};
		const lines: string[] = [];
		const task: MetaTask = {
			id: "t0001",
			repoDir: repo,
			projectKey: "local/repo",
			request: "Do it",
			baseCommit: commit,
			budgetUsd: 2,
		};
		const attempts = await createRunArms({
			dir: join(root, "arms"),
			drivers: { relay: driver },
			log: (line) => lines.push(line),
			watch: {
				stop: stop.signal,
				stopReason: () => "another attempt, a1, was proven first",
				finished: (attempt) => {
					ended.push(`${attempt.arm.id} ${attempt.ending}`);
					if (attempt.arm.id === "a1") stop.abort();
				},
			},
		})(task, profileWith({ ok: true, checks: [] }), {
			arms: [armSpec("a1"), armSpec("a2")],
			budgetUsd: 2,
			reason: "a test",
		});
		expect(ended).toEqual(["a1 finished", "a2 superseded"]);
		const [first, second] = attempts;
		expect(first?.ending).toBe("finished");
		expect(second).toMatchObject({
			ending: "superseded",
			error: "it was stopped before it finished: another attempt, a1, was proven first",
			costUsd: 0.05,
		});
		// What it did so far is still there, and said how it ended.
		expect(second?.diff).toContain("a2.txt");
		expect(lines).toContain("t0001 arm a2 (Relay, its own model) was stopped: another attempt, a1, was proven first");
		expect(armRows(attempts, "a1")[1]?.words.ending).toBe("stopped: another attempt was proven first");
	});

	it("checks the stand-in's attempts as they end, and picks with those checks", async () => {
		const checked: string[] = [];
		const verify = standInVerify({
			checks: ["npm test"],
			e2b: false,
			runArms: async () => [],
			queueChecks: async (_task, each) => {
				checked.push(each.arm.id);
				return [{ name: "npm test", kind: "project", passed: each.arm.id === "a2", detail: "" }];
			},
		});
		const session = verify.start?.(
			{ id: "t0001", repoDir: repo, projectKey: "local/repo", request: "Do it", baseCommit: commit, budgetUsd: 1 },
			profileWith({ ok: true, checks: ["npm test"] }),
			{ armsHeldUsd: () => 0 },
		);
		if (!session) throw new Error("the stand-in checks attempts as they end");
		const attempt = (id: string, extra: Partial<FinishedAttempt> = {}): FinishedAttempt => ({
			arm: armSpec(id),
			worktree: `/w/${id}`,
			baseCommit: commit,
			diff: `diff --git a/${id}.txt b/${id}.txt\n+++ b/${id}.txt\n`,
			steps: [],
			costUsd: 0.1,
			durationMs: 1000,
			ending: "finished",
			...extra,
		});
		expect(await session.check(attempt("a2"))).toMatchObject({ armId: "a2", proven: true });
		expect(await session.check(attempt("a3"))).toMatchObject({ armId: "a3", proven: false });
		const pick = await session.pick([
			attempt("a1", { ending: "superseded", error: "it was stopped before it finished" }),
			attempt("a2"),
			attempt("a3"),
		]);
		expect(pick.picked).toBe("a2");
		expect(checked).toEqual(["a2", "a3"]);
		expect(pick.reason).toContain("a1 was stopped before it finished, as another attempt was proven first");
	});

	it("counts a run with a superseded arm for its whole set of arms, neither for nor against that arm", () => {
		const line = (armId: string, extra: Partial<ArmOutcome>): ArmOutcome => ({
			at: "2026-10-25T00:00:00.000Z",
			projectKey: "local/repo",
			taskId: "t0001",
			kind: "bug",
			difficulty: "hard",
			arm: { harness: "relay", model: "default", strategy: "direct", budgetUsd: 1, where: "local" },
			ending: "finished",
			verified: false,
			picked: false,
			costUsd: 0.1,
			durationMs: 1000,
			armId,
			...extra,
		});
		const runs = runsOf([
			line("a1", { verified: true, picked: true }),
			line("a2", {
				arm: { harness: "claude-code", model: "default", strategy: "direct", budgetUsd: 1, where: "local" },
				ending: "superseded",
			}),
		]);
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatchObject({ proven: true, costUsd: 0.2 });
		expect(runs[0]?.arms.map((each) => each.harness).sort()).toEqual(["claude-code", "relay"]);
		// A person's cancel still leaves its run out.
		expect(runsOf([line("a1", { ending: "cancelled" })])).toEqual([]);
	});
});

describe("a queue run that stops the other arms once one is proven (round 3)", () => {
	let root: string;
	let repo: string;
	let stateDir: string;
	let worktreesDir: string;
	let store: QueueStore;
	let events: RunEventLog;
	const gate = 'test "$(cat answer.txt)" = 42';
	const commands: QueueCommands = { initialize: [], maintenance: [], gates: [gate] };

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "meta-early-q-"));
		repo = join(root, "repo");
		stateDir = join(root, "state");
		worktreesDir = join(stateDir, "worktrees");
		initRepo(repo);
		store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		events = new RunEventLog(join(root, "run"), "run-1");
	});

	afterEach(() => {
		setMetaPart("record", undefined);
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	it("keeps the first proven attempt, stops the one still working, records it so, and counts what it spent", async () => {
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3, usd: 2 } });
		const recorded: FinishedAttempt[][] = [];
		setMetaPart("record", () => async (_task, _profile, attempts) => {
			recorded.push(attempts);
		});
		let slowStopped = false;
		const workers: Record<string, TaskRunner> = {
			a1: {
				run: async (request) => {
					writeFileSync(join(request.cwd, "answer.txt"), "42\n");
					request.onCost?.(0.2);
					return {};
				},
			},
			a2: {
				run: async (request) => {
					request.onCost?.(0.05);
					await new Promise<void>((resolve) =>
						request.signal.addEventListener("abort", () => resolve(), { once: true }),
					);
					slowStopped = true;
					return { error: "the attempt was stopped" };
				},
			},
		};
		const lines: string[] = [];
		const worked = queueRunnerFor({
			enabled: true,
			runner: workers.a1 as TaskRunner,
			meta: () => ({
				repo,
				projectKey: "local/repo",
				queueDir: stateDir,
				commands,
				relayRunner: (arm) => workers[arm.id],
				worktreesDir,
				e2b: false,
				attempts: 2,
				log: (line) => lines.push(line),
			}),
		});
		const summary = await runSupervisor({ repo, store, runner: worked.runner, commands, worktreesDir, events });
		expect(summary.verified).toBe(1);
		expect(slowStopped).toBe(true);
		const [task] = (await store.read()).tasks;
		expect(git(repo, "show", `${task?.commit}:answer.txt`)).toBe("42");
		// Both arms' spend is the attempt's: a1's $0.20 and what a2 spent before it was stopped.
		expect(task?.history[0]?.costUsd).toBeCloseTo(0.25, 9);
		expect(
			lines.some((line) =>
				line.startsWith("t0001 a1 is proven as soon as its arm ended (its change passed the project's checks"),
			),
		).toBe(true);
		expect(lines.some((line) => line.endsWith("so the attempts still working are stopped: a2"))).toBe(true);
		// The router's record has a2 stopped for that reason; the report's table says so.
		expect(recorded[0]?.map((attempt) => [attempt.arm.id, attempt.ending])).toEqual([
			["a1", "finished"],
			["a2", "superseded"],
		]);
		const logged = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; [key: string]: unknown });
		expect(logged.find((event) => event.type === "meta.proven")).toMatchObject({ arm: "a1", stopped: ["a2"] });
		const picked = logged.find((event) => event.type === "meta.pick") as
			| { picked: string; attempts: Array<{ arm: string; words: { ending: string } }> }
			| undefined;
		expect(picked?.picked).toBe("a1");
		expect(picked?.attempts.map((row) => [row.arm, row.words.ending])).toEqual([
			["a1", "finished"],
			["a2", "stopped: another attempt was proven first"],
		]);
	});
});

describe("nothing proven after the repair try: an honest stop, work kept (round 3)", () => {
	let root: string;
	let repo: string;
	let stateDir: string;
	let worktreesDir: string;
	let store: QueueStore;
	let events: RunEventLog;
	const commands: QueueCommands = {
		initialize: [],
		maintenance: [],
		gates: ["test -f done.txt", 'test "$(cat answer.txt)" = 42'],
	};

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "meta-kept-"));
		repo = join(root, "repo");
		stateDir = join(root, "state");
		worktreesDir = join(stateDir, "worktrees");
		initRepo(repo);
		store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		events = new RunEventLog(join(root, "run"), "run-1");
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	it("keeps the closest attempt's change on a local branch and as a patch, says so once, and removes the copies", async () => {
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3, usd: 2 } });
		const workers: Record<string, TaskRunner> = {
			// Fails the first check.
			a1: {
				run: async (request) => {
					writeFileSync(join(request.cwd, "answer.txt"), "40\n");
					return {};
				},
			},
			// Passes the first check and fails the second: the closest.
			a2: {
				run: async (request) => {
					writeFileSync(join(request.cwd, "answer.txt"), "41\n");
					writeFileSync(join(request.cwd, "done.txt"), "yes\n");
					return {};
				},
			},
		};
		const lines: string[] = [];
		const worked = queueRunnerFor({
			enabled: true,
			runner: workers.a1 as TaskRunner,
			meta: () => ({
				repo,
				projectKey: "local/repo",
				queueDir: stateDir,
				commands,
				relayRunner: (arm) => workers[arm.id],
				worktreesDir,
				e2b: false,
				attempts: 2,
				log: (line) => lines.push(line),
			}),
		});
		const summary = await runSupervisor({ repo, store, runner: worked.runner, commands, worktreesDir, events });
		expect(summary.verified).toBe(0);
		const [task] = (await store.read()).tasks;
		const patch = join(stateDir, "meta", "best", "t0001.patch");
		const sentence = `Relay made 2 tries at once (Relay), but none was handed over: the closest, a2's, still fails \`test "$(cat answer.txt)" = 42\`, and its work is kept on the local branch relay/t0001/best-attempt (never pushed) and in ${patch}.`;
		expect(task?.history[0]?.detail).toContain("no attempt was good enough to hand over: ");
		expect(task?.history[0]?.detail).toContain(sentence);
		expect(lines).toContain(`t0001 ${sentence}`);
		// The closest attempt's work, on a local branch from the task's base, and as a patch that applies there.
		expect(git(repo, "show", "relay/t0001/best-attempt:answer.txt")).toBe("41");
		expect(git(repo, "show", "relay/t0001/best-attempt:done.txt")).toBe("yes");
		expect(git(repo, "rev-parse", "relay/t0001/best-attempt^")).toBe(git(repo, "rev-parse", "main"));
		expect(readFileSync(patch, "utf8")).toContain("+41");
		const fresh = join(root, "fresh");
		git(repo, "worktree", "add", "-q", "--detach", fresh, "main");
		git(fresh, "apply", "--check", patch);
		// Never pushed: there is no remote, and nothing tried to reach one.
		expect(git(repo, "remote")).toBe("");
		// The report's table of attempts carries the sentence; every arm's copy is gone.
		const logged = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; [key: string]: unknown });
		expect(logged.filter((event) => event.type === "meta.pick").at(-1)).toMatchObject({
			picked: null,
			kept: sentence,
		});
		expect(existsSync(join(stateDir, "meta", "arms", "t0001"))).toBe(false);
		expect(git(repo, "worktree", "list")).not.toContain(join("meta", "arms"));
	});

	it("says there is no work to keep when no attempt changed anything", async () => {
		const commit = git(repo, "rev-parse", "HEAD");
		const kept = await keepBestAttempt({
			repo,
			queueDir: stateDir,
			task: { id: "t0002", repoDir: repo, projectKey: "local/repo", request: "x", baseCommit: commit, budgetUsd: 1 },
			attempts: [
				{
					arm: { id: "a1", harness: "codex", model: "default", strategy: "direct", budgetUsd: 1, where: "local" },
					worktree: repo,
					baseCommit: commit,
					diff: "",
					steps: [],
					costUsd: 0,
					durationMs: 1,
					ending: "failed",
					error: "Codex is not installed on this machine",
				},
			],
			pick: { picked: null, checks: {}, repaired: false, reason: "", costUsd: 0 },
		});
		expect(kept).toEqual({
			sentence:
				"Relay made one try with Codex, but none was handed over, as none changed anything that could be checked, so there is no work to keep.",
			// Rewrite 8: what failed, in the person's words, for the stopped card; "tries" only when there was more than one.
			cause: "nothing was changed that could be checked",
		});
		expect(git(repo, "branch", "--list", "relay/t0002/best-attempt")).toBe("");
	});
});

describe("limits across tasks: one machine pool and each provider's calls (round 3)", () => {
	let root: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "meta-limits-"));
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	it("starts at E2B's Hobby plan's 20 machines and 8 calls to each provider, and settings change them", () => {
		expect(RELAY_ARCH.limits).toEqual({ e2bMachines: 20, providerCalls: { anthropic: 8, openai: 8 } });
		expect(machinePool({ agentDir: root }).max).toBe(20);
		expect(machinePool({ agentDir: root, setting: 3 }).max).toBe(3);
		expect(providerPools({ agentDir: root })("anthropic").max).toBe(8);
		expect(providerPools({ agentDir: root, setting: { openai: 2 } })("openai").max).toBe(2);
		const settings = SettingsManager.inMemory({ meta: { machines: 5, providerCalls: { anthropic: 4, openai: 0 } } });
		expect(settings.getMetaMachines()).toBe(5);
		expect(settings.getMetaProviderCalls()).toEqual({ anthropic: 4 });
		expect(SettingsManager.inMemory({ meta: { machines: 2.5 } }).getMetaMachines()).toBeUndefined();
		expect(SettingsManager.inMemory({}).getMetaProviderCalls()).toBeUndefined();
		expect(describeArch(RELAY_ARCH, "relay.arch.json").join("\n")).toContain(
			"At most 20 E2B machines at once on this machine, every arm and check in E2B together; one that finds none free waits.",
		);
	});

	it("makes one who finds every slot in use wait, never fail, in the order they came, and says so", async () => {
		const lines: string[] = [];
		const options = { dir: join(root, "slots"), max: 1, noun: "E2B machine", from: "a test", pollMs: 20 };
		// Two pools on one folder stand for two Relay processes.
		const one = new SlotPool({ ...options, log: (line) => lines.push(line) });
		const two = new SlotPool({ ...options, log: (line) => lines.push(line) });
		const first = await one.acquire({ what: "t0001's sandbox" });
		const order: string[] = [];
		const second = two.acquire({ what: "t0002's sandbox" }).then((release) => {
			order.push("t0002");
			return release;
		});
		const third = two.acquire({ what: "t0003's sandbox" }).then((release) => {
			order.push("t0003");
			return release;
		});
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(order).toEqual([]);
		expect(one.inUse()).toBe(1);
		expect(lines).toContain(
			"t0002's sandbox waits for a free E2B machine: all 1 that this machine runs at once are in use (a test)",
		);
		first();
		const releaseSecond = await second;
		expect(order).toEqual(["t0002"]);
		releaseSecond();
		(await third)();
		expect(order).toEqual(["t0002", "t0003"]);
		expect(lines.some((line) => line.startsWith("t0002's sandbox has its E2B machine after waiting"))).toBe(true);
		expect(one.inUse()).toBe(0);
	});

	it("stops a wait with its signal, and takes back a slot whose process is gone", async () => {
		const dead = 999_999;
		const options = { dir: join(root, "slots"), max: 1, noun: "E2B machine", from: "a test", pollMs: 20 };
		const pool = new SlotPool({ ...options, alive: (pid) => pid !== dead });
		const held = await pool.acquire({ what: "a" });
		const stop = new AbortController();
		const waiting = pool.acquire({ what: "b", signal: stop.signal });
		stop.abort(new Error("the task was stopped"));
		await expect(waiting).rejects.toThrow("the task was stopped");
		held();
		// A process that died holding a slot never gave it back: the next one takes it back.
		mkdirSync(options.dir, { recursive: true });
		writeFileSync(join(options.dir, "slot-0.json"), JSON.stringify({ pid: dead, token: "old", what: "x", at: 0 }));
		const taken = await pool.acquire({ what: "c" });
		expect(JSON.parse(readFileSync(join(options.dir, "slot-0.json"), "utf8")).pid).toBe(process.pid);
		taken();
	});

	it("makes a second E2B sandbox wait for the machine pool until the first is killed", async () => {
		const cloud = new FakeE2BCloud(join(root, "cloud"));
		const lines: string[] = [];
		const control = new DirectSandboxControl({
			api: new E2BApi({ key: FAKE_E2B_KEY, baseUrl: FAKE_E2B_API, fetch: cloud.fetch }),
			stateDir: join(root, "e2b"),
			slots: new SlotPool({
				dir: join(root, "slots"),
				max: 1,
				noun: "E2B machine",
				from: "a test",
				pollMs: 20,
				log: (line) => lines.push(line),
			}),
		});
		try {
			const first = await control.startTask({ repo: "r", task: "t0001-a1", template: "base" });
			let started = false;
			const second = control.startTask({ repo: "r", task: "t0001-a2", template: "base" }).then((lease) => {
				started = true;
				return lease;
			});
			await new Promise((resolve) => setTimeout(resolve, 80));
			expect(started).toBe(false);
			expect(cloud.sandboxes.size).toBe(1);
			expect(lines).toContain(
				"t0001-a2's sandbox waits for a free E2B machine: all 1 that this machine runs at once are in use (a test)",
			);
			await first.finish();
			const lease = await second;
			expect(cloud.sandboxes.size).toBe(2);
			await lease.finish();
		} finally {
			cloud.stopAll();
		}
	});

	it("holds an arm's model call in E2B until its provider has a free slot, and says so", async () => {
		const pool = new SlotPool({
			dir: join(root, "anthropic"),
			max: 1,
			noun: "model call to Anthropic",
			from: "a test",
			pollMs: 20,
		});
		const lines: string[] = [];
		const logged = new SlotPool({
			dir: join(root, "anthropic"),
			max: 1,
			noun: "model call to Anthropic",
			from: "a test",
			pollMs: 20,
			log: (line) => lines.push(line),
		});
		const busy = await pool.acquire({ what: "another task's arm" });
		const fetched: string[] = [];
		const written: string[] = [];
		const host = new ModelProxyHost({
			upstream: { provider: "anthropic", baseUrl: "https://api.anthropic.com", headers: { "x-api-key": "k" } },
			budgetUsd: 5,
			fetch: async (url) => {
				fetched.push(url);
				return new Response(JSON.stringify({ usage: { input_tokens: 10, output_tokens: 1 } }), {
					headers: { "content-type": "application/json" },
				});
			},
			onLine: () => {},
			onOverBudget: () => {},
			slots: logged,
			what: "t0001's arm a2",
		});
		host.attach({
			write: async (data) => {
				written.push(new TextDecoder().decode(data));
			},
		});
		host.stdout(
			`${JSON.stringify({ t: "req", id: 1, method: "POST", path: "/v1/messages", headers: {}, body: "" })}\n`,
		);
		await new Promise((resolve) => setTimeout(resolve, 80));
		expect(fetched).toEqual([]);
		expect(lines).toContain(
			"t0001's arm a2's model call waits for a free model call to Anthropic: all 1 that this machine runs at once are in use (a test)",
		);
		busy();
		for (let tries = 0; tries < 50 && !written.join("").includes('"t":"end"'); tries++) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		expect(fetched).toEqual(["https://api.anthropic.com/v1/messages"]);
		expect(written.join("")).toContain('"t":"end"');
		// The slot is given back once the answer has streamed.
		expect(pool.inUse()).toBe(0);
	});
});
