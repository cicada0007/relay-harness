import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunEventLog } from "../src/events.js";
import { ensureWorktree, pushBranch } from "../src/git.js";
import { writePlanRecord } from "../src/plans.js";
import { writeRunReport } from "../src/report/write.js";
import { emptySetupRecord, readSetupRecord, writeSetupRecord } from "../src/setup.js";
import { QueueStore } from "../src/store.js";
import { historyDetail, type QueueCommands, runSupervisor } from "../src/supervisor.js";
import type {
	PublishContext,
	PullRequestRef,
	RunRequest,
	RunResult,
	RunReviewInput,
	Task,
	TaskEvent,
	TaskPublisher,
	TaskReviewer,
	TaskReviewInput,
	TaskRouter,
	TaskRunner,
} from "../src/types.js";
import { configureGit, git, initRepo, localRepo, scratch } from "./helpers.js";

class ScriptedRunner implements TaskRunner {
	readonly requests: RunRequest[] = [];
	constructor(private readonly script: (request: RunRequest) => RunResult | Promise<RunResult>) {}
	async run(request: RunRequest): Promise<RunResult> {
		this.requests.push(request);
		return this.script(request);
	}
}

function commands(gates: string[], extra: Partial<QueueCommands> = {}): QueueCommands {
	return { initialize: [], maintenance: [], gates, ...extra };
}

const REPORT_PATH = /^\.relay\/reports\/\d{4}-\d{2}-\d{2}-[a-z0-9-]+\.md$/u;

describe("runSupervisor", () => {
	let root: string;
	let repo: string;
	let worktreesDir: string;
	let store: QueueStore;

	beforeEach(async () => {
		root = scratch("supervisor-test-");
		repo = join(root, "repo");
		worktreesDir = join(root, "worktrees");
		initRepo(repo);
		store = await QueueStore.init(join(root, "state"), { repo: localRepo(repo), baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	it("verifies a task in its own worktree, commits it to relay/<slug>, and commits its report on top", async () => {
		const { task } = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			return { sessionFile: "/sessions/a.jsonl", turns: 4 };
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f done.txt"]),
			worktreesDir,
		});

		expect(summary).toEqual({
			verified: 1,
			parked: 0,
			retried: 0,
			interrupted: 0,
			costUsd: 0,
			stopReason: "drained",
		});
		const [saved] = (await store.read()).tasks;
		expect(saved?.status).toBe("verified");
		expect(saved?.branch).toBe("relay/create-done-txt");
		expect(saved?.attempts).toBe(1);
		expect(saved?.sessionFile).toBe("/sessions/a.jsonl");
		expect(saved?.history[0]).toMatchObject({ outcome: "verified", turns: 4, commit: saved?.commit });
		expect(saved?.history[0]?.gates?.map((gate) => [gate.command, gate.exitCode])).toEqual([["test -f done.txt", 0]]);
		expect(git(repo, "show", `${task.branch}:done.txt`)).toBe("ok");
		expect(runner.requests[0]?.cwd).toBe(join(worktreesDir, task.id));
		expect(existsSync(join(worktreesDir, task.id))).toBe(false);
		expect(existsSync(join(repo, "done.txt"))).toBe(false);

		// The gates ran on the code commit; the report is its own commit on top of it.
		expect(saved?.commit).toBe(git(repo, "rev-parse", `${task.branch}~1`));
		expect(saved?.reportPath).toMatch(REPORT_PATH);
		expect(git(repo, "diff", "--name-only", `${task.branch}~1`, task.branch)).toBe(saved?.reportPath);
		expect(git(repo, "log", "-1", "--format=%s", task.branch)).toBe("Add the relay queue report for create-done-txt");
		const report = git(repo, "show", `${task.branch}:${saved?.reportPath}`);
		expect(report).toContain("# Run report: Create done.txt\n");
		expect(report).toContain("t0001 Create done.txt is done: its checks passed in a clean checkout of");
		expect(report).toContain("- [ ] Review and merge `relay/create-done-txt` for t0001 Create done.txt");
		expect(report).toContain("- `test -f done.txt` passed in 0s, local, not sandboxed.");
		expect(report).toContain("- `done.txt`: added; docs");
	});

	it("retries once with the gate output, the failing command and the files changed so far", async () => {
		await store.addTask({ title: "Make the gate pass", brief: "Make the gate pass" });
		const gate = "test -f done.txt || (echo missing done.txt; exit 3)";
		const runner = new ScriptedRunner(({ cwd, attempt }) => {
			writeFileSync(join(cwd, attempt === 1 ? "partial.txt" : "done.txt"), `attempt ${attempt}\n`);
			return {};
		});

		const summary = await runSupervisor({ repo, store, runner, commands: commands([gate]), worktreesDir });

		expect(summary.verified).toBe(1);
		expect(summary.retried).toBe(1);
		expect(runner.requests).toHaveLength(2);
		expect(runner.requests[0]?.retry).toBeUndefined();
		const retry = runner.requests[1]?.retry;
		expect(retry?.failure).toContain("exited 3");
		expect(retry?.failure).toContain("missing done.txt");
		expect(retry?.failingCommand).toBe(gate);
		expect(retry?.changedFiles).toEqual(["partial.txt"]);
		const [saved] = (await store.read()).tasks;
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["gate_failed", "verified"]);
		expect(git(repo, "show", `${saved?.branch}:partial.txt`)).toBe("attempt 1");
	});

	it("parks a task after its second failed attempt, keeping the worktree and committing the report", async () => {
		const { task } = await store.addTask({ title: "Impossible", brief: "Impossible" });
		const runner = new ScriptedRunner(({ cwd, attempt }) => {
			writeFileSync(join(cwd, `try-${attempt}.txt`), "x\n");
			return {};
		});

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["false"]), worktreesDir });

		expect(summary).toMatchObject({ verified: 0, parked: 1, retried: 1 });
		const [saved] = (await store.read()).tasks;
		expect(saved?.status).toBe("parked");
		expect(saved?.attempts).toBe(2);
		expect(saved?.parkedReason).toContain("Check `false` exited 1");
		expect(saved?.parkedReason).toContain("(second try)");
		expect(existsSync(join(worktreesDir, task.id, "try-2.txt"))).toBe(true);
		expect(saved?.reportPath).toMatch(REPORT_PATH);
		const report = git(repo, "show", `${task.branch}:${saved?.reportPath}`);
		expect(report).toContain("# Run report: Impossible\n");
		expect(report).toContain("t0001 Impossible stopped: Check `false` exited 1");
		expect(report).toContain("- [ ] Decide what to do with t0001 Impossible, which stopped: Check `false` exited 1");
		expect(report).toContain("Why t0001 stopped:");
		expect(report).toContain("- `false` exited 1 in 0s, local, not sandboxed.");
	});

	it("does not verify a change that touches files outside the scope, and says which", async () => {
		await store.addTask({ title: "Strays outside", brief: "Strays outside" });
		const runner = new ScriptedRunner(({ cwd }) => {
			mkdirSync(join(cwd, "src"), { recursive: true });
			writeFileSync(join(cwd, "src", "feature.txt"), "in scope\n");
			writeFileSync(join(cwd, ".env"), "SECRET=1\n");
			writeFileSync(join(cwd, "notes.txt"), "not in scope\n");
			return {};
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["true"], { scope: { allow: ["src/**"], deny: ["**/.env"] } }),
			worktreesDir,
		});

		expect(summary.parked).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["scope_failed", "scope_failed"]);
		expect(saved?.lastFailure).toContain("The change touches 2 files outside the task's scope in commit");
		expect(saved?.lastFailure).toContain("- .env (matches the deny pattern `**/.env`)");
		expect(saved?.lastFailure).toContain("- notes.txt (matches no allow pattern)");
		expect(runner.requests[1]?.retry?.failure).toContain("outside the task's scope");
	});

	it("moves on to the next task after parking one", async () => {
		await store.addTask({ title: "Does nothing", brief: "Does nothing" });
		await store.addTask({ title: "Does it", brief: "Does it" });
		const runner = new ScriptedRunner(({ cwd, task }) => {
			if (task.title === "Does it") {
				writeFileSync(join(cwd, "done.txt"), "ok\n");
			}
			return {};
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f done.txt"]),
			worktreesDir,
		});

		expect(summary).toMatchObject({ verified: 1, parked: 1 });
		expect((await store.read()).tasks.map((task) => task.status)).toEqual(["parked", "verified"]);
	});

	it("parks a task that changed nothing, however its session ended", async () => {
		await store.addTask({ title: "Declines the work", brief: "Declines the work" });
		const runner = new ScriptedRunner(() => ({}));

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		expect(summary.parked).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["no_changes", "no_changes"]);
		expect(saved?.parkedReason).toBe(
			"The attempt changed nothing: relay/declines-the-work has no changes compared with main. (second try)",
		);
		expect(runner.requests[1]?.retry?.failure).toContain("The attempt changed nothing");
	});

	it("gives an agent's first blocked report one more attempt, with its note in the brief and out of the branch (D-74)", async () => {
		const { task } = await store.addTask({ title: "Needs a real service", brief: "Needs a real service" });
		const note = [
			"# Blocked",
			"",
			"The request conflicts with an existing test. It asks for",
			"an error on empty input, and the test expects an empty list.",
			"",
		].join("\n");
		const seenAtStart: boolean[] = [];
		const runner = new ScriptedRunner(({ cwd, attempt }) => {
			seenAtStart.push(existsSync(join(cwd, "BLOCKED.md")));
			if (attempt === 1) {
				writeFileSync(join(cwd, "BLOCKED.md"), note);
			} else {
				writeFileSync(join(cwd, "done.txt"), "ok\n");
			}
			return {};
		});

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		expect(summary).toMatchObject({ verified: 1, parked: 0, retried: 1 });
		expect(seenAtStart).toEqual([false, false]);
		const retry = runner.requests[1]?.retry;
		expect(retry?.blockedNoteRemoved).toBe(true);
		expect(retry?.failure).toContain(
			"Waiting on you: The request conflicts with an existing test. It asks for an error on empty input, and the test expects an empty list.",
		);
		const [saved] = (await store.read()).tasks;
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["blocked", "verified"]);
		// The note stays in the blocked attempt's commit, and the branch no longer has it.
		expect(git(repo, "show", `${saved?.history[0]?.commit}:BLOCKED.md`)).toContain("conflicts with an existing test");
		expect(git(repo, "ls-tree", "--name-only", task.branch)).not.toContain("BLOCKED.md");
	});

	it("parks a task the agent reports blocked twice, with its note as the reason", async () => {
		await store.addTask({ title: "Needs a real service", brief: "Needs a real service" });
		const runner = new ScriptedRunner(({ cwd }) => {
			// Hard-wrapped, as agents write it: the reason joins the lines and keeps the sentences that fit.
			writeFileSync(
				join(cwd, "BLOCKED.md"),
				[
					"# Blocked",
					"",
					"The service address can never resolve. Its domain is",
					"reserved, so nothing answers there. No attempt can pass the test that needs it,",
					"however it is written, and retrying only spends more.",
					"",
					"Details follow.",
					"",
				].join("\n"),
			);
			return {};
		});

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		expect(summary).toMatchObject({ verified: 0, parked: 1, retried: 1 });
		expect(runner.requests).toHaveLength(2);
		const [saved] = (await store.read()).tasks;
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["blocked", "blocked"]);
		expect(saved?.parkedReason).toBe(
			"Waiting on you: The service address can never resolve. Its domain is reserved, so nothing answers there. (second try)",
		);
		expect(git(repo, "show", `${saved?.branch}:${saved?.reportPath}`)).toContain("Details follow.");
	});

	it("parks a task at once when the Decider's words are in BLOCKED.md (D-74)", async () => {
		await store.addTask({ title: "Ambiguous", brief: "Ambiguous" });
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(
				join(cwd, "BLOCKED.md"),
				"# Blocked\n\nThe Decider, consulted because the worker has a design choice the task does not settle, sent this task to a person. Decide the storage format.\n",
			);
			return {};
		});

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		expect(summary).toMatchObject({ verified: 0, parked: 1, retried: 0 });
		expect(runner.requests).toHaveLength(1);
		const [saved] = (await store.read()).tasks;
		expect(saved?.parkedReason).toContain("(first try)");
	});

	it("runs a planned task on the branch before its plan's parked task, and tells it what it passed over (D-74)", async () => {
		const a = (await store.addTask({ title: "Add a.txt", brief: "Add a.txt", planId: "p1" })).task;
		const b = (await store.addTask({ title: "Add b.txt", brief: "Add b.txt", dependsOn: a.id, planId: "p1" })).task;
		const c = (await store.addTask({ title: "Add c.txt", brief: "Add c.txt", dependsOn: b.id, planId: "p1" })).task;
		const events = new RunEventLog(join(root, "run"), "r1");
		const runner = new ScriptedRunner(({ cwd, task }) => {
			// b changes nothing, so it is parked after its two attempts.
			if (task.id !== b.id) {
				writeFileSync(join(cwd, `${task.slug}.txt`), "ok\n");
			}
			return {};
		});

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir, events });

		expect(summary).toMatchObject({ verified: 2, parked: 1 });
		const forC = runner.requests.find((request) => request.task.id === c.id);
		expect(forC?.base).toBe(a.branch);
		expect(forC?.passedOver).toEqual([{ id: b.id, title: "Add b.txt" }]);
		expect(forC?.plannedWith?.map((task) => task.id)).toEqual([a.id, b.id]);
		const saved = (await store.read()).tasks.find((task) => task.id === c.id);
		expect(saved?.status).toBe("verified");
		expect(saved?.dependsOn).toBe(a.id);
		expect(saved?.passedOver).toEqual([b.id]);
		expect(git(repo, "show", `${c.branch}:add-a-txt.txt`)).toBe("ok");
		const logged = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as TaskEvent)
			.filter((event) => event.type === "task.rebased");
		expect(logged).toEqual([
			{ ts: expect.any(String), run: "r1", type: "task.rebased", passedOver: b.id, dependsOn: a.id, taskId: c.id },
		]);
	});

	it("parks a task when a third run dies during its attempt, without running it again (D-41)", async () => {
		await store.addTask({ title: "Keeps crashing", brief: "Keeps crashing" });
		// Two runs died during the attempt, and a third is running it.
		for (let run = 1; run <= 3; run++) {
			await store.claimNext();
			if (run < 3) {
				await store.recoverInterrupted();
			}
		}
		const runner = new ScriptedRunner(() => ({}));

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		expect(summary).toMatchObject({ verified: 0, parked: 1 });
		expect(runner.requests).toHaveLength(0);
		const [saved] = (await store.read()).tasks;
		expect(saved?.parkedReason).toBe("runs stopped during its first try 3 times");
	});

	it("gives a resumed attempt's record the usage its checkpoint holds and no earlier record does (D-42)", async () => {
		const { task } = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		await store.update(task.id, (current) => {
			// A clean stop recorded 2 turns and $0.25. The run after it died after 3 more turns and $0.15.
			current.history.push({
				attempt: 1,
				startedAt: 0,
				finishedAt: 1,
				outcome: "interrupted",
				turns: 2,
				costUsd: 0.25,
			});
		});
		const runner = new ScriptedRunner(({ cwd, onCost }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			onCost?.(0.1);
			return { turns: 4, resumed: { turns: 5, costUsd: 0.4 } };
		});

		await runSupervisor({ repo, store, runner, commands: commands(["test -f done.txt"]), worktreesDir });

		const [saved] = (await store.read()).tasks;
		expect(saved?.status).toBe("verified");
		expect(saved?.history.map((entry) => [entry.outcome, entry.turns])).toEqual([
			["interrupted", 2],
			["verified", 7],
		]);
		expect(saved?.history[1]?.costUsd).toBeCloseTo(0.25);
	});

	it("records the tokens its runner reports, by bucket, on the attempt's record, its progress and its attempt.finished (DASH-07)", async () => {
		const { task } = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		const events = new RunEventLog(join(root, "run"), "r1");
		const first = { input: 1_000, output: 200, cacheRead: 0, cacheWrite: 3_000 };
		const both = { input: 1_400, output: 450, cacheRead: 3_000, cacheWrite: 3_100 };
		const runner = new ScriptedRunner(({ cwd, onCost, onProgress }) => {
			onProgress?.({ turn: 1, costUsd: 0.01, tokens: first, toolCalls: 1 });
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			onProgress?.({ turn: 2, costUsd: 0.02, tokens: both, toolCalls: 1 });
			onCost?.(0.02, both);
			return { turns: 2 };
		});

		await runSupervisor({ repo, store, runner, commands: commands(["test -f done.txt"]), worktreesDir, events });

		const [saved] = (await store.read()).tasks;
		expect(saved?.history.map((entry) => entry.tokens)).toEqual([both]);
		const logged = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		expect(logged.filter((event) => event.type === "attempt.progress").map((event) => event.tokens)).toEqual([
			first,
			both,
		]);
		expect(logged.filter((event) => event.type === "attempt.finished")).toEqual([
			expect.objectContaining({ taskId: task.id, attempt: 1, costUsd: 0.02, tokens: both }),
		]);
	});

	it("records what the branch changes, in files and lines, on each checked attempt's record and its attempt.finished (TEAM-14)", async () => {
		const { task } = await store.addTask({ title: "Grow a file", brief: "Grow a file" });
		const events = new RunEventLog(join(root, "run"), "r1");
		const gate = "test -f done.txt";
		const runner = new ScriptedRunner(({ cwd, attempt }) => {
			if (attempt === 1) {
				writeFileSync(join(cwd, "notes.txt"), "one\ntwo\nthree\n");
				writeFileSync(join(cwd, "README.md"), "base, changed\n");
				writeFileSync(join(cwd, "logo.bin"), Buffer.from([0, 1, 2, 0, 255]));
			} else {
				writeFileSync(join(cwd, "done.txt"), "ok\n");
			}
			return { turns: attempt === 1 ? 7 : 3 };
		});

		await runSupervisor({ repo, store, runner, commands: commands([gate]), worktreesDir, events });

		const [saved] = (await store.read()).tasks;
		// The first attempt: three files, three lines added, one replaced, and a binary file that counts no lines.
		// The second is the whole branch against its base, the first attempt's work included, before the report's commit.
		expect(saved?.history.map((entry) => [entry.outcome, entry.diff])).toEqual([
			["gate_failed", { files: 3, added: 4, deleted: 1 }],
			["verified", { files: 4, added: 5, deleted: 1 }],
		]);
		const logged = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>)
			.filter((event) => event.type === "attempt.finished");
		expect(logged.map((event) => event.diff)).toEqual([
			{ files: 3, added: 4, deleted: 1 },
			{ files: 4, added: 5, deleted: 1 },
		]);
		expect(git(repo, "diff", "--name-only", `main...${task.branch}`).split("\n")).toContain(saved?.reportPath);
	});

	it("records a diff of nothing for an attempt that changed nothing, and none when the run failed before its work was committed (TEAM-14)", async () => {
		await store.addTask({ title: "Do nothing", brief: "Do nothing" });
		await store.addTask({ title: "Fail to start", brief: "Fail to start" });
		const runner = new ScriptedRunner(({ task }) => (task.id === "t0001" ? {} : { error: "the provider refused" }));

		await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		const [nothing, failed] = (await store.read()).tasks;
		expect(nothing?.history.map((entry) => [entry.outcome, entry.diff])).toEqual([
			["no_changes", { files: 0, added: 0, deleted: 0 }],
			["no_changes", { files: 0, added: 0, deleted: 0 }],
		]);
		expect(failed?.history.map((entry) => [entry.outcome, entry.diff])).toEqual([
			["error", undefined],
			["error", undefined],
		]);
	});

	it("gives a resumed attempt's record the tokens its checkpoint holds and no earlier record does, or none when it holds none (DASH-07)", async () => {
		await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		await store.addTask({ title: "Create other.txt", brief: "Create other.txt" });
		for (const id of ["t0001", "t0002"]) {
			await store.update(id, (current) => {
				current.history.push({
					attempt: 1,
					startedAt: 0,
					finishedAt: 1,
					outcome: "interrupted",
					turns: 2,
					costUsd: 0.25,
					tokens: { input: 100, output: 10, cacheRead: 1_000, cacheWrite: 50 },
				});
			});
		}
		const thisRun = { input: 7, output: 3, cacheRead: 20, cacheWrite: 1 };
		const runner = new ScriptedRunner(({ task, cwd, onCost }) => {
			writeFileSync(join(cwd, `${task.id}.txt`), "ok\n");
			onCost?.(0.1, thisRun);
			// t0001's checkpoint recorded tokens: 30 input, 2 output, 500 cache read and 10 cache write past the record.
			// t0002's was written before tokens were: what the run that died used is unknown.
			return task.id === "t0001"
				? {
						turns: 4,
						resumed: {
							turns: 5,
							costUsd: 0.4,
							tokens: { input: 130, output: 12, cacheRead: 1_500, cacheWrite: 60 },
						},
					}
				: { turns: 4, resumed: { turns: 5, costUsd: 0.4 } };
		});

		await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		const [known, unknown] = (await store.read()).tasks;
		expect(known?.history.map((entry) => entry.tokens)).toEqual([
			{ input: 100, output: 10, cacheRead: 1_000, cacheWrite: 50 },
			{ input: 37, output: 5, cacheRead: 520, cacheWrite: 11 },
		]);
		expect(unknown?.history[1]?.outcome).toBe("verified");
		expect(unknown?.history[1]?.tokens).toBeUndefined();
		// Its spend is still whole: spend never waited on tokens.
		expect(unknown?.history[1]?.costUsd).toBeCloseTo(0.25);
	});

	it("logs each turn's progress to the run's events, in order", async () => {
		const { task } = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		const events = new RunEventLog(join(root, "run"), "r1");
		const runner = new ScriptedRunner(({ cwd, onProgress }) => {
			onProgress?.({ turn: 1, costUsd: 0.01, toolCalls: 2, changed: false });
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			onProgress?.({ turn: 2, costUsd: 0.02, toolCalls: 1, changed: true });
			return { turns: 2 };
		});

		await runSupervisor({ repo, store, runner, commands: commands(["test -f done.txt"]), worktreesDir, events });

		const progress = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>)
			.filter((event) => event.type === "attempt.progress");
		expect(
			progress.map(({ taskId, attempt, turn, toolCalls, changed }) => ({
				taskId,
				attempt,
				turn,
				toolCalls,
				changed,
			})),
		).toEqual([
			{ taskId: task.id, attempt: 1, turn: 1, toolCalls: 2, changed: false },
			{ taskId: task.id, attempt: 1, turn: 2, toolCalls: 1, changed: true },
		]);
	});

	it("parks a task at once when its runner gave up on a stuck session, saying why (D-43)", async () => {
		await store.addTask({ title: "Needs a real service", brief: "Needs a real service" });
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "notes.txt"), "tried\n");
			return {
				turns: 3,
				stuck: {
					signal: "idle",
					detail: "3 turns in a row without a tool call",
					reason: "The service it needs can never be reached.",
					handoffs: 0,
				},
			};
		});

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		expect(summary).toMatchObject({ verified: 0, parked: 1, retried: 0 });
		expect(runner.requests).toHaveLength(1);
		const [saved] = (await store.read()).tasks;
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["stuck"]);
		expect(saved?.parkedReason).toBe(
			"The agent was stuck and its model judged that the task cannot be finished: The service it needs can never be reached. (first try)",
		);
		expect(saved?.lastFailure).toContain("What showed it was stuck: 3 turns in a row without a tool call.");
	});

	it("copies each gate's JUnit output into the run's artifacts, and logs its counts and every attempt (D-44, D-45)", async () => {
		const { task } = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		const events = new RunEventLog(join(root, "run"), "r1");
		const runner = new ScriptedRunner(({ cwd, onCost }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			onCost?.(0.02);
			return { turns: 2 };
		});
		const xml =
			'<testsuites><testsuite name="done"><testcase name="exists" time="0.01"/><testcase name="is ok"><failure message="nope"/></testcase><testcase name="later"><skipped/></testcase></testsuite></testsuites>';
		const gate = `mkdir -p reports && printf '%s' '${xml}' > reports/junit.xml`;

		await runSupervisor({
			repo,
			store,
			runner,
			commands: commands([gate, "true"], { junit: { [gate]: "reports/junit.xml" }, tests: [gate] }),
			worktreesDir,
			events,
		});

		const logged = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		const tests = logged.filter((event) => event.type === "check.tests");
		expect(tests).toEqual([
			expect.objectContaining({ taskId: task.id, attempt: 1, command: gate, tests: 3, failed: 1, skipped: 1 }),
		]);
		expect(readFileSync(join(root, "run", String(tests[0]?.artifact)), "utf8")).toBe(xml);
		expect(logged.filter((event) => event.type === "attempt.finished")).toEqual([
			expect.objectContaining({
				taskId: task.id,
				attempt: 1,
				outcome: "verified",
				turns: 2,
				costUsd: 0.02,
				// The blueprint's test gates are marked, so the report asks only them for JUnit output.
				gates: [
					expect.objectContaining({ command: gate, test: true }),
					expect.objectContaining({ command: "true", test: false }),
				],
			}),
		]);
	});

	it("keeps JUnit output under .relay/junit out of the task's commits (D-45)", async () => {
		const { task } = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			// As the session's own gates would leave it.
			mkdirSync(join(cwd, ".relay", "junit"), { recursive: true });
			writeFileSync(join(cwd, ".relay", "junit", "test.xml"), "<testsuites/>\n");
			return {};
		});

		await runSupervisor({ repo, store, runner, commands: commands(["test -f done.txt"]), worktreesDir });

		const [saved] = (await store.read()).tasks;
		expect(saved?.status).toBe("verified");
		expect(git(repo, "show", "--name-only", "--format=", `${task.branch}~1`)).toBe("done.txt");
	});

	it("stops claiming once the queue is paused, and says so (D-54)", async () => {
		await store.addTask({ title: "First", brief: "Create first.txt" });
		await store.addTask({ title: "Second", brief: "Create second.txt" });
		const runner = new ScriptedRunner(async ({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			// Paused while the first attempt works: it finishes, and nothing more starts.
			await store.pause("from a test");
			return {};
		});

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		expect(summary).toMatchObject({ verified: 1, stopReason: "paused" });
		expect(runner.requests).toHaveLength(1);
		const tasks = (await store.read()).tasks;
		expect(tasks.map((task) => task.status)).toEqual(["verified", "queued"]);
	});

	it("stops claiming when a spending ceiling is reached, and says which", async () => {
		await store.addTask({ title: "First", brief: "Create first.txt" });
		await store.addTask({ title: "Second", brief: "Create second.txt" });
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			return {};
		});
		let checks = 0;

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["true"]),
			worktreesDir,
			beforeClaim: async () => (++checks > 1 ? "the organization's daily ceiling of $20.00 was reached" : undefined),
		});

		expect(summary).toMatchObject({
			verified: 1,
			stopReason: "ceiling",
			ceiling: "the organization's daily ceiling of $20.00 was reached",
		});
		expect(runner.requests).toHaveLength(1);
		expect((await store.read()).tasks.map((task) => task.status)).toEqual(["verified", "queued"]);
	});

	it("stops the run when the ceilings cannot be checked", async () => {
		await store.addTask({ title: "First", brief: "Create first.txt" });
		const runner = new ScriptedRunner(() => ({}));
		const lines: string[] = [];

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["true"]),
			worktreesDir,
			beforeClaim: async () => {
				throw new Error("policies.json is not valid JSON");
			},
			log: (line) => lines.push(line),
		});

		expect(summary).toMatchObject({
			stopReason: "ceiling",
			ceiling: "the spending ceilings could not be checked: policies.json is not valid JSON",
		});
		expect(runner.requests).toHaveLength(0);
		expect(lines).toContain("could not check the spending ceilings: policies.json is not valid JSON");
	});

	it("takes a task a person cancelled off the queue, keeping its worktree and recording the note", async () => {
		const { task } = await store.addTask({ title: "Cancelled", brief: "Cancelled" });
		await store.addTask({ title: "Next", brief: "Next" });
		const runner = new ScriptedRunner(({ cwd, attempt, task: running }) => {
			writeFileSync(join(cwd, "partial.txt"), `${running.id} attempt ${attempt}\n`);
			return running.id === task.id ? { turns: 3, cancelled: "wrong approach" } : {};
		});
		const events = new RunEventLog(join(root, "run"), "r1");
		const seen: TaskEvent[] = [];

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["true"]),
			worktreesDir,
			events,
			onTaskEvent: (_task, event) => {
				seen.push(event);
			},
		});

		expect(summary).toMatchObject({ verified: 1, parked: 0, cancelled: 1 });
		const [saved] = (await store.read()).tasks;
		expect(saved).toMatchObject({
			status: "removed",
			removedReason: "cancelled by a person: wrong approach",
			attempts: 0,
		});
		expect(saved?.finishedAt).toBeTypeOf("number");
		expect(saved?.history).toEqual([
			expect.objectContaining({ outcome: "interrupted", turns: 3, detail: "cancelled by a person: wrong approach" }),
		]);
		expect(readFileSync(join(worktreesDir, task.id, "partial.txt"), "utf8")).toBe("t0001 attempt 1\n");
		expect(seen.filter((event) => event.taskId === task.id).map((event) => event.type)).toEqual([
			"attempt.started",
			"attempt.finished",
			"task.cancelled",
		]);
		expect(seen.find((event) => event.type === "task.cancelled")).toMatchObject({
			attempt: 1,
			note: "wrong approach",
		});
	});

	it("puts a paused attempt back in the queue with its session, unspent, and stops at the paused queue (DASH-10)", async () => {
		const { task } = await store.addTask({ title: "Paused", brief: "Paused" });
		await store.addTask({ title: "Next", brief: "Next" });
		// The pause arrives with the queue's own, as pauseQueueNow sends them.
		const runner = new ScriptedRunner(async ({ cwd, task: running }) => {
			writeFileSync(join(cwd, "partial.txt"), `${running.id}\n`);
			await store.pause("lunch");
			return { sessionFile: "/sessions/paused.jsonl", turns: 5, paused: "lunch" };
		});
		const events = new RunEventLog(join(root, "run"), "r1");
		const seen: TaskEvent[] = [];

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["true"]),
			worktreesDir,
			events,
			onTaskEvent: (_task, event) => {
				seen.push(event);
			},
		});

		expect(summary).toMatchObject({ verified: 0, parked: 0, interrupted: 1, paused: 1, stopReason: "paused" });
		expect(runner.requests.map((request) => request.task.id)).toEqual([task.id]);
		const [saved, next] = (await store.read()).tasks;
		expect(saved).toMatchObject({ status: "queued", attempts: 0, sessionFile: "/sessions/paused.jsonl" });
		expect(saved?.history).toEqual([
			expect.objectContaining({ attempt: 1, outcome: "interrupted", turns: 5, detail: "paused by a person: lunch" }),
		]);
		expect(next?.status).toBe("queued");
		expect(readFileSync(join(worktreesDir, task.id, "partial.txt"), "utf8")).toBe("t0001\n");
		expect(seen.map((event) => event.type)).toEqual(["attempt.started", "attempt.finished", "task.paused"]);
		expect(seen.at(-1)).toMatchObject({ attempt: 1, turns: 5, reason: "lunch" });

		// Resumed, the next run takes the same attempt again, in the session it stopped in.
		await store.resume();
		const resumed = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			return { turns: 2 };
		});
		const second = await runSupervisor({ repo, store, runner: resumed, commands: commands(["true"]), worktreesDir });
		expect(second).toMatchObject({ verified: 2 });
		expect(resumed.requests[0]).toMatchObject({
			attempt: 1,
			task: { id: task.id, sessionFile: "/sessions/paused.jsonl" },
		});
		const [done] = (await store.read()).tasks;
		expect(done?.history.map((entry) => [entry.attempt, entry.outcome, entry.turns])).toEqual([
			[1, "interrupted", 5],
			[1, "verified", 2],
		]);
	});

	it("counts a failed agent run as a failed attempt, without verifying anything", async () => {
		await store.addTask({ title: "Crashy", brief: "Crashy" });
		const runner = new ScriptedRunner(() => ({ error: "provider unavailable" }));

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		expect(summary.parked).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["error", "error"]);
		expect(saved?.lastFailure).toBe("The agent run failed: provider unavailable");
	});

	it("verifies what a session did when it used up its turn budget", async () => {
		await store.addTask({ title: "Runs out of turns", brief: "Runs out of turns" });
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			return { stoppedAtTurnBudget: true, turns: 3 };
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f done.txt"]),
			worktreesDir,
		});

		expect(summary.verified).toBe(1);
		expect((await store.read()).tasks[0]?.history[0]?.turns).toBe(3);
	});

	it("refuses to run a queue that has no gates", async () => {
		await store.addTask({ title: "No verification", brief: "No verification" });
		const runner = new ScriptedRunner(() => ({}));

		await expect(runSupervisor({ repo, store, runner, commands: commands([]), worktreesDir })).rejects.toThrow(
			"no test, lint or build command",
		);
		expect(runner.requests).toHaveLength(0);
	});

	it("recovers tasks a dead run left running", async () => {
		await store.addTask({ title: "Recover me", brief: "Recover me" });
		await store.claimNext();
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			return {};
		});

		await runSupervisor({ repo, store, runner, commands: commands(["test -f done.txt"]), worktreesDir });

		const [saved] = (await store.read()).tasks;
		expect(saved?.status).toBe("verified");
		expect(saved?.attempts).toBe(1);
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["interrupted", "verified"]);
	});

	it("returns an interrupted attempt to the queue without spending an attempt", async () => {
		await store.addTask({ title: "Long task", brief: "Long task" });
		const controller = new AbortController();
		const runner = new ScriptedRunner(({ signal }) => {
			controller.abort();
			signal.throwIfAborted();
			return {};
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["true"]),
			worktreesDir,
			signal: controller.signal,
		});

		expect(summary).toMatchObject({ interrupted: 1, stopReason: "stopped" });
		const [saved] = (await store.read()).tasks;
		expect(saved?.status).toBe("queued");
		expect(saved?.attempts).toBe(0);
	});

	it("runs tasks concurrently in separate worktrees", async () => {
		for (const name of ["a", "b", "c"]) {
			await store.addTask({ title: `Create ${name}`, brief: `Create ${name}` });
		}
		let active = 0;
		let maxActive = 0;
		const runner = new ScriptedRunner(async ({ cwd, task }) => {
			active++;
			maxActive = Math.max(maxActive, active);
			await new Promise((resolve) => setTimeout(resolve, 50));
			writeFileSync(join(cwd, `${task.title.slice(-1)}.txt`), "x\n");
			active--;
			return {};
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["ls *.txt > /dev/null"]),
			worktreesDir,
			concurrency: 3,
		});

		expect(summary.verified).toBe(3);
		expect(maxActive).toBeGreaterThan(1);
		expect(new Set((await store.read()).tasks.map((task) => task.commit)).size).toBe(3);
	});

	it("runs the agents of tasks marked runsAlone one at a time, while other tasks still overlap", async () => {
		for (const name of ["plan-a", "plan-b", "key-c"]) {
			await store.addTask({ title: `Create ${name}`, brief: `Create ${name}` });
		}
		let active = 0;
		let maxActive = 0;
		let planActive = 0;
		let maxPlanActive = 0;
		const runner = new ScriptedRunner(async ({ cwd, task }) => {
			const onPlan = task.title.includes("plan-");
			active++;
			if (onPlan) planActive++;
			maxActive = Math.max(maxActive, active);
			maxPlanActive = Math.max(maxPlanActive, planActive);
			await new Promise((resolve) => setTimeout(resolve, 60));
			writeFileSync(join(cwd, `${task.title.slice(-6)}.txt`), "x\n");
			active--;
			if (onPlan) planActive--;
			return {};
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["ls *.txt > /dev/null"]),
			worktreesDir,
			concurrency: 3,
			runsAlone: (task) => task.title.includes("plan-"),
		});

		expect(summary.verified).toBe(3);
		expect(maxPlanActive).toBe(1);
		expect(maxActive).toBeGreaterThan(1);
	});

	it("puts a task back without spending its attempt when another process holds what it needs", async () => {
		await store.addTask({ title: "Locked elsewhere", brief: "Locked elsewhere" });
		await store.addTask({ title: "Waits its turn", brief: "Waits its turn" });
		const runner = new ScriptedRunner(() => ({
			error: "Claude plan: this session is open in another Relay process",
			providerLimit: {
				message: "Claude plan: this session is open in another Relay process",
				what: "this task's Claude plan session is open in another Relay process",
			},
		}));

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		expect(summary).toMatchObject({ interrupted: 1, stopReason: "provider_limit" });
		expect(runner.requests).toHaveLength(1);
		const [first, second] = (await store.read()).tasks;
		expect(first).toMatchObject({ status: "queued", attempts: 0 });
		expect(first?.history.at(-1)?.detail).toBe(
			"this task's Claude plan session is open in another Relay process: Claude plan: this session is open in another Relay process",
		);
		expect(second).toMatchObject({ status: "queued", attempts: 0 });
	});

	it("verifies only committed work, so a file git ignores cannot make the gates pass", async () => {
		writeFileSync(join(repo, ".gitignore"), "generated.txt\n");
		git(repo, "add", ".gitignore");
		git(repo, "commit", "-q", "-m", "ignore generated.txt");
		await store.addTask({ title: "Generate the file", brief: "Generate the file" });
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "generated.txt"), "only in this worktree\n");
			writeFileSync(join(cwd, "notes.txt"), "a committed change\n");
			return {};
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f generated.txt"]),
			worktreesDir,
		});

		expect(summary.parked).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(saved?.lastFailure).toContain("Check `test -f generated.txt` exited 1 in a clean checkout of commit");
		expect(existsSync(join(worktreesDir, `${saved?.id}.verify`))).toBe(false);
	});

	it("keeps the work on the task branch when the agent switches branches", async () => {
		await store.addTask({ title: "Wander off", brief: "Wander off" });
		const runner = new ScriptedRunner(({ cwd }) => {
			git(cwd, "checkout", "-q", "-b", "elsewhere");
			writeFileSync(join(cwd, "wandered.txt"), "x\n");
			return {};
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f wandered.txt"]),
			worktreesDir,
		});

		expect(summary.verified).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(saved?.commit).toBe(git(repo, "rev-parse", `${saved?.branch}~1`));
		expect(git(repo, "show", `${saved?.branch}:wandered.txt`)).toBe("x");
	});

	it("stops an agent run that outlives its attempt time and counts the attempt as failed", async () => {
		await store.addTask({ title: "Hangs", brief: "Hangs" });
		const runner = new ScriptedRunner(
			({ signal }) =>
				new Promise<RunResult>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				}),
		);

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["true"]),
			worktreesDir,
			attemptTimeoutMs: 50,
		});

		expect(summary.parked).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["error", "error"]);
		expect(saved?.lastFailure).toContain("did not finish within");
	});

	it("saves the session file as soon as the runner reports it, so a stopped attempt resumes that session", async () => {
		await store.addTask({ title: "Long task", brief: "Long task" });
		const controller = new AbortController();
		const runner = new ScriptedRunner(async ({ signal, onSessionFile }) => {
			await onSessionFile?.("/sessions/early.jsonl");
			controller.abort();
			signal.throwIfAborted();
			return {};
		});

		await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["true"]),
			worktreesDir,
			signal: controller.signal,
		});

		const [saved] = (await store.read()).tasks;
		expect(saved?.status).toBe("queued");
		expect(saved?.sessionFile).toBe("/sessions/early.jsonl");
	});

	it("initializes a worktree once, and runs maintenance before every attempt and in every clean checkout", async () => {
		const logFile = join(root, "commands.log");
		await store.addTask({ title: "Needs setup", brief: "Needs setup" });
		const runner = new ScriptedRunner(({ cwd, attempt }) => {
			writeFileSync(join(cwd, attempt === 1 ? "first.txt" : "done.txt"), "x\n");
			return {};
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f done.txt"], {
				initialize: ['echo "init $(basename "$PWD")" >> "$COMMANDS_LOG"'],
				maintenance: ['echo "maint $(basename "$PWD")" >> "$COMMANDS_LOG"'],
			}),
			worktreesDir,
			env: { COMMANDS_LOG: logFile },
		});

		expect(summary.verified).toBe(1);
		expect(readFileSync(logFile, "utf8").trim().split("\n")).toEqual([
			"init t0001",
			"maint t0001",
			"init t0001.verify",
			"maint t0001.verify",
			"maint t0001",
			"init t0001.verify",
			"maint t0001.verify",
		]);
	});

	it("leaves an attempt's preparation to a runner that prepares it, and still checks in a clean checkout (D-89)", async () => {
		const logFile = join(root, "commands.log");
		await store.addTask({ title: "Prepared elsewhere", brief: "Prepared elsewhere" });
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "x\n");
			return {};
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			runnerPrepares: true,
			commands: commands(["test -f done.txt"], {
				initialize: ['echo "init $(basename "$PWD")" >> "$COMMANDS_LOG"'],
				maintenance: ['echo "maint $(basename "$PWD")" >> "$COMMANDS_LOG"'],
			}),
			worktreesDir,
			env: { COMMANDS_LOG: logFile },
		});

		expect(summary.verified).toBe(1);
		expect(runner.requests).toHaveLength(1);
		// Nothing ran in the task's worktree here: the runner's sandbox did that. The clean checkout still prepares.
		expect(readFileSync(logFile, "utf8").trim().split("\n")).toEqual(["init t0001.verify", "maint t0001.verify"]);
		expect((await store.read()).tasks[0]?.initialized).toBeUndefined();
	});

	it("parks a task whose worktree cannot be initialized, without running the agent", async () => {
		await store.addTask({ title: "Broken setup", brief: "Broken setup" });
		const runner = new ScriptedRunner(() => ({}));

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["true"], { initialize: ["echo cannot install; exit 9"] }),
			worktreesDir,
		});

		expect(summary.parked).toBe(1);
		expect(runner.requests).toHaveLength(0);
		const [saved] = (await store.read()).tasks;
		expect(saved?.history.map((entry) => entry.outcome)).toEqual(["error", "error"]);
		expect(saved?.lastFailure).toContain("Setting up the task's branch failed during initialize");
		expect(saved?.lastFailure).toContain("cannot install");
		expect(saved?.history[1]?.failingCommand).toBe("echo cannot install; exit 9");
	});

	it("starts a dependent task from the branch of the task it builds on", async () => {
		const upstream = (await store.addTask({ title: "Add a", brief: "Add a" })).task;
		await store.addTask({ title: "Add b on top", brief: "Add b on top", dependsOn: upstream.id });
		const sawUpstreamWork: boolean[] = [];
		const runner = new ScriptedRunner(({ cwd, task }) => {
			if (task.title === "Add a") {
				writeFileSync(join(cwd, "a.txt"), "a\n");
			} else {
				sawUpstreamWork.push(existsSync(join(cwd, "a.txt")));
				writeFileSync(join(cwd, "b.txt"), "b\n");
			}
			return {};
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f a.txt"]),
			worktreesDir,
		});

		expect(summary.verified).toBe(2);
		expect(sawUpstreamWork).toEqual([true]);
		const [first, second] = (await store.read()).tasks;
		execFileSync("git", ["merge-base", "--is-ancestor", first?.commit ?? "", second?.commit ?? ""], { cwd: repo });
		// The dependent's report names only what it changed, not what it inherited.
		const report = git(repo, "show", `${second?.branch}:${second?.reportPath}`);
		expect(report).toContain("- `b.txt`: added; docs");
		expect(report).not.toContain("`a.txt`");
	});

	it("parks the tasks that build on a parked task, and never runs them", async () => {
		const upstream = (await store.addTask({ title: "Fails", brief: "Fails" })).task;
		await store.addTask({ title: "Builds on it", brief: "Builds on it", dependsOn: upstream.id });
		const runner = new ScriptedRunner(() => ({}));

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["false"]), worktreesDir });

		expect(summary.parked).toBe(2);
		expect(runner.requests.every((request) => request.task.id === upstream.id)).toBe(true);
		expect((await store.read()).tasks[1]?.parkedReason).toBe("upstream t0001 parked");
	});

	it("stops claiming new attempts once the run has spent its cap, and records what each attempt spent", async () => {
		for (const name of ["a", "b", "c"]) {
			await store.addTask({ title: `Create ${name}`, brief: `Create ${name}` });
		}
		const runner = new ScriptedRunner((request) => {
			writeFileSync(join(request.cwd, `${request.task.title.slice(-1)}.txt`), "x\n");
			request.onCost?.(0.6);
			return {};
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["ls *.txt > /dev/null"]),
			worktreesDir,
			spendCapUsd: 1,
		});

		expect(runner.requests).toHaveLength(2);
		expect(summary).toMatchObject({ verified: 2, stopReason: "spend_cap" });
		expect(summary.costUsd).toBeCloseTo(1.2);
		const tasks = (await store.read()).tasks;
		expect(tasks.map((task) => task.status)).toEqual(["verified", "verified", "queued"]);
		expect(tasks[0]?.history.at(-1)?.costUsd).toBe(0.6);
	});

	it("starts nothing once the --until time has passed", async () => {
		await store.addTask({ title: "Too late", brief: "Too late" });
		const runner = new ScriptedRunner(() => ({}));

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["true"]),
			worktreesDir,
			deadline: Date.now() - 1,
		});

		expect(summary.stopReason).toBe("until");
		expect(runner.requests).toHaveLength(0);
		expect((await store.read()).tasks[0]?.status).toBe("queued");
	});

	it("records every task state change in the run's event log and hands it on", async () => {
		await store.addTask({ title: "Logged", brief: "Logged" });
		const events = new RunEventLog(join(root, "run"), "run-1");
		const handed: TaskEvent[] = [];
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			return {};
		});

		await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f done.txt"]),
			worktreesDir,
			events,
			onTaskEvent: (_task, event) => {
				handed.push(event);
			},
		});

		const lines = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as TaskEvent & { run: string; ts: string });
		expect(lines.map((line) => line.type)).toEqual(["attempt.started", "attempt.finished", "task.verified"]);
		expect(lines.every((line) => line.run === "run-1" && line.taskId === "t0001" && Boolean(line.ts))).toBe(true);
		expect(handed.map((event) => event.type)).toEqual(["attempt.started", "attempt.finished", "task.verified"]);
	});

	it("links each attempt to the sessions it writes, in the run's log only (DASH-11)", async () => {
		await store.addTask({ title: "Two sessions", brief: "Two sessions" });
		const events = new RunEventLog(join(root, "run"), "run-1");
		const handed: TaskEvent[] = [];
		const runner = new ScriptedRunner(async ({ cwd, attempt, onSessionFile, task }) => {
			if (attempt === 1) {
				// A first attempt's session is named once the runner makes it.
				await onSessionFile?.(join(root, "state", "sessions", "first.jsonl"));
				return {};
			}
			// A retry goes on with the task's session, then starts a fresh one after a stuck session (D-43).
			await onSessionFile?.(task.sessionFile ?? "");
			await onSessionFile?.(join(root, "state", "sessions", "fresh.jsonl"));
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			return {};
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f done.txt"]),
			worktreesDir,
			events,
			onTaskEvent: (_task, event) => {
				handed.push(event);
			},
		});

		expect(summary.verified).toBe(1);
		const lines = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as TaskEvent);
		const first = join(root, "state", "sessions", "first.jsonl");
		const fresh = join(root, "state", "sessions", "fresh.jsonl");
		expect(
			lines
				.filter((line) => line.type === "attempt.started" || line.type === "attempt.session")
				.map((line) => [line.type, line.attempt, line.sessionFile ?? null]),
		).toEqual([
			["attempt.started", 1, null],
			["attempt.session", 1, first],
			["attempt.started", 2, first],
			["attempt.session", 2, fresh],
		]);
		expect(lines.find((line) => line.type === "attempt.session")?.taskId).toBe("t0001");
		// The link is the run log's: it is not a task state change handed to the session, and the report never names it.
		expect(handed.map((event) => event.type)).not.toContain("attempt.session");
		expect(handed.filter((event) => event.type === "attempt.started").map((event) => event.sessionFile)).toEqual([
			undefined,
			undefined,
		]);
		const [saved] = (await store.read()).tasks;
		expect(saved?.sessionFile).toBe(fresh);
		const report = git(repo, "show", `${saved?.branch}:${saved?.reportPath}`);
		expect(report).not.toContain("first.jsonl");
		expect(report).not.toContain("fresh.jsonl");
		expect(report).not.toContain("attempt.session");
	});

	it("says each try in words, and a task's tier, routing row and folder only with verbose", async () => {
		const router: TaskRouter = {
			async route() {
				return {
					route: {
						tier: "fast",
						row: "small-low-risk",
						reviewAtDone: false,
						model: "faux/fast",
						decider: "faux/decider",
						policyVersion: "abc123def456",
						routedAt: 1,
					},
					costUsd: 0,
				};
			},
		};
		for (const verbose of [false, true]) {
			const own = await QueueStore.init(join(root, `state-${verbose}`), {
				repo: localRepo(repo),
				baseBranch: "main",
			});
			const { task } = await own.addTask({ title: `Never ${verbose}`, brief: "Never" });
			const lines: string[] = [];
			const folders = join(root, `worktrees-${verbose}`);
			await runSupervisor({
				repo,
				store: own,
				runner: new ScriptedRunner(({ cwd }) => {
					writeFileSync(join(cwd, "tried.txt"), "tried\n");
					return {};
				}),
				router,
				commands: commands(["false"]),
				worktreesDir: folders,
				log: (line) => lines.push(line),
				...(verbose ? { verbose: true } : {}),
			});
			const said = lines.filter((line) => line.startsWith(task.id));
			expect(said).toContain(
				verbose ? `${task.id} runs on faux/fast (fast tier, row small-low-risk)` : `${task.id} runs on faux/fast`,
			);
			expect(said).toContain(`${task.id} first try started on ${task.branch} from main`);
			expect(said).toContain(`${task.id} first try not verified (a check failed); it gets a second try`);
			expect(said).toContain(`${task.id} second try started on ${task.branch} from main`);
			const setAside = said.find((line) => line.startsWith(`${task.id} set aside: Check \`false\` exited 1`));
			expect(setAside).toMatch(
				verbose
					? `(second try); its branch is kept, at ${join(folders, task.id)}`
					: /\(second try\); its branch is kept$/u,
			);
		}
	});

	it("routes a task once, before its first attempt, and keeps the route through its retry (D-46)", async () => {
		await store.addTask({ title: "Two tries", brief: "Two tries" });
		const events = new RunEventLog(join(root, "run"), "run-1");
		const routed: string[] = [];
		const router: TaskRouter = {
			async route(task) {
				routed.push(task.id);
				return {
					route: {
						tier: "fast",
						row: "small-low-risk",
						reviewAtDone: false,
						model: "faux/fast",
						decider: "faux/decider",
						suggested: "fast",
						policyVersion: "abc123def456",
						routedAt: 1,
					},
					profile: {
						size: "S",
						risk: "low",
						kind: "code",
						crossFile: false,
						singleLanguage: true,
						testsExist: true,
					},
					doneCriteria: ["done.txt says ok"],
					costUsd: 0.02,
				};
			},
		};
		let runs = 0;
		const runner = new ScriptedRunner(({ cwd }) => {
			runs++;
			writeFileSync(join(cwd, "done.txt"), runs === 1 ? "not yet\n" : "ok\n");
			return { turns: 1 };
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			router,
			commands: commands(["grep -qx ok done.txt"]),
			worktreesDir,
			events,
		});

		expect(routed).toEqual(["t0001"]);
		expect(runner.requests.map((request) => request.task.route?.model)).toEqual(["faux/fast", "faux/fast"]);
		expect(runner.requests[0]?.task.doneCriteria).toEqual(["done.txt says ok"]);
		expect(summary.verified).toBe(1);
		expect(summary.costUsd).toBeCloseTo(0.02);
		const [saved] = (await store.read()).tasks;
		expect(saved?.route).toMatchObject({ tier: "fast", model: "faux/fast", row: "small-low-risk" });
		expect(saved?.profile?.size).toBe("S");
		const lines = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as TaskEvent);
		expect(lines.map((line) => line.type)).toEqual([
			"attempt.started",
			"route.assigned",
			"attempt.finished",
			"task.retry",
			"attempt.started",
			"attempt.finished",
			"task.verified",
		]);
		expect(lines[1]).toMatchObject({
			tier: "fast",
			model: "faux/fast",
			decider: "faux/decider",
			row: "small-low-risk",
			suggested: "fast",
			policyVersion: "abc123def456",
			costUsd: 0.02,
		});
		expect(lines[4]).toMatchObject({ attempt: 2, model: "faux/fast", tier: "fast" });

		const report = git(repo, "show", `${saved?.branch}:${saved?.reportPath}`);
		expect(report).toContain("| 1 | t0001 Two tries | faux/fast (fast) | done on its second try, checks green |");
		expect(report).toContain(
			"routed to the fast tier, faux/fast: table row small-low-risk; asking faux/decider cost $0.02.",
		);
		expect(report).toContain("| faux/fast | worker, fast tier | 2 | $0.00 |");
		expect(report).toContain("| faux/decider | Decider, routing | – | $0.02 |");
		expect(report).toContain("The Decider was 100% of this run's spend.");
	});

	it("puts a task back in the queue, unrouted, when the run stops while it is being routed", async () => {
		await store.addTask({ title: "Stopped", brief: "Stopped" });
		const controller = new AbortController();
		const router: TaskRouter = {
			async route() {
				controller.abort();
				throw new Error("aborted");
			},
		};
		const runner = new ScriptedRunner(() => ({}));

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			router,
			commands: commands(["true"]),
			worktreesDir,
			signal: controller.signal,
		});

		expect(summary).toMatchObject({ interrupted: 1, stopReason: "stopped" });
		expect(runner.requests).toHaveLength(0);
		const [saved] = (await store.read()).tasks;
		expect(saved?.status).toBe("queued");
		expect(saved?.route).toBeUndefined();
		expect(saved?.attempts).toBe(0);
	});

	it("has the Decider review each verified task before its report, and the run once it ends (D-49)", async () => {
		await store.addTask({ title: "Reviewed", brief: "Create done.txt" });
		const events = new RunEventLog(join(root, "run"), "run-1");
		const seen: { task?: TaskReviewInput; run?: RunReviewInput } = {};
		const reviewer: TaskReviewer = {
			async reviewTask(input) {
				seen.task = input;
				return {
					review: {
						summary: "Adds done.txt, as asked.",
						changes: [{ path: "done.txt", major: true, reason: "the file the task asked for" }],
						needsYou: ["Check the wording of done.txt."],
					},
					decider: "faux/decider",
					costUsd: 0.03,
				};
			},
			async reviewRun(input) {
				seen.run = input;
				return {
					review: { summary: "The run created done.txt.", needsYou: ["Tell the team done.txt exists."] },
					decider: "faux/decider",
					costUsd: 0.02,
				};
			},
		};
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			return { turns: 1 };
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			reviewer,
			commands: commands(["test -f done.txt"]),
			worktreesDir,
			events,
		});

		expect(summary.costUsd).toBeCloseTo(0.05);
		expect(seen.task?.request).toBe("Create done.txt");
		expect(seen.task?.changes).toEqual([{ path: "done.txt", status: "added" }]);
		expect(seen.task?.diff).toContain("+ok");
		expect(seen.run?.requests).toEqual(["Create done.txt"]);
		expect(
			seen.run?.tasks.map((entry) => [entry.task.id, entry.task.status, entry.changes.map((c) => c.path)]),
		).toEqual([["t0001", "verified", ["done.txt"]]]);
		expect(seen.run?.tasks[0]?.diff).toContain("+ok");
		expect(seen.run?.tasks[0]?.diff).not.toContain(".relay/reports");
		// What the task's review listed, so the run's review does not list it again.
		expect(seen.run?.tasks[0]?.needsYou).toEqual(["Check the wording of done.txt."]);
		expect(seen.task?.plannedWith).toBeUndefined();
		const lines = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as TaskEvent);
		expect(lines.map((line) => [line.type, line.taskId ?? null, line.scope ?? null])).toEqual([
			["attempt.started", "t0001", null],
			["review.final", "t0001", "task"],
			["attempt.finished", "t0001", null],
			["task.verified", "t0001", null],
			["review.final", null, "run"],
		]);

		const [saved] = (await store.read()).tasks;
		const report = git(repo, "show", `${saved?.branch}:${saved?.reportPath}`);
		expect(report).toContain("## Summary\n\nAdds done.txt, as asked.\n");
		expect(report).toContain("- [ ] t0001 Reviewed: Check the wording of done.txt.");
		expect(report).toContain("### Major (the Decider's classification: behaviour, API, schema, dependencies)");
		expect(report).toContain("- `done.txt`: added; the file the task asked for");
		expect(report).toContain("Sorted into major and minor by the Decider, with its reason for each file.");
		expect(report).toContain("| faux/decider | Decider, reviews | – | $0.03 |");

		const runReport = readFileSync(
			await writeRunReport({
				dir: join(root, "state"),
				runId: "run-1",
				repo,
				repoName: "local/repo",
				store,
				eventsFile: events.file,
				startedAt: Date.now() - 60_000,
			}),
			"utf8",
		);
		expect(runReport).toContain("## Summary\n\nThe run created done.txt.\n");
		expect(runReport).toContain("- [ ] Tell the team done.txt exists.");
		expect(runReport).toContain("- [ ] t0001 Reviewed: Check the wording of done.txt.");
		expect(runReport).toContain("| faux/decider | Decider, reviews | – | $0.05 |");
	});

	it("shows a task's review the other tasks planned from the same request", async () => {
		await store.addTask({ title: "Delete notes", brief: "Deleting notes", planId: "plan-1" });
		await store.addTask({
			title: "Search notes",
			brief: "Searching notes",
			planId: "plan-1",
			doneCriteria: ["a Search box filters the list"],
		});
		await store.addTask({ title: "Unrelated", brief: "Something else" });
		const planned = new Map<string, string[]>();
		const reviewer: TaskReviewer = {
			async reviewTask(input) {
				planned.set(
					input.task.id,
					(input.plannedWith ?? []).map((other) => other.id),
				);
				return { costUsd: 0, skipped: "failed" };
			},
			async reviewRun() {
				return { costUsd: 0, skipped: "failed" };
			},
		};
		const runner = new ScriptedRunner(({ cwd, task }) => {
			writeFileSync(join(cwd, `${task.id}.txt`), "ok\n");
			return {};
		});

		await runSupervisor({ repo, store, runner, reviewer, commands: commands(["true"]), worktreesDir });

		expect(Object.fromEntries(planned)).toEqual({ t0001: ["t0002"], t0002: ["t0001"], t0003: [] });
	});

	it("gives a planned task's attempt the whole request from its plan, and any other task none", async () => {
		const request = "1. Add repeat(text, times).\n2. Add pad(text, width), padding with spaces.";
		await writePlanRecord(store.dir, {
			id: "plan-long",
			createdAt: 0,
			prompt: request,
			decider: "faux/decider",
			costUsd: 0,
			calls: 1,
			taskIds: ["t0001"],
		});
		mkdirSync(join(store.dir, "plans"), { recursive: true });
		writeFileSync(join(store.dir, "plans", "plan-broken.json"), "{not json");
		await store.addTask({ title: "Add repeat", brief: "Add repeat, part 1.", planId: "plan-long" });
		await store.addTask({ title: "Lost plan", brief: "Add pad.", planId: "plan-missing" });
		await store.addTask({ title: "Broken plan", brief: "Add trim.", planId: "plan-broken" });
		await store.addTask({ title: "Unplanned", brief: "Add center." });
		const runner = new ScriptedRunner(({ cwd, task }) => {
			writeFileSync(join(cwd, `${task.id}.txt`), "ok\n");
			return {};
		});

		const summary = await runSupervisor({ repo, store, runner, commands: commands(["true"]), worktreesDir });

		// A plan record that is missing or cannot be read leaves the request out; it never fails the attempt.
		expect(summary.verified).toBe(4);
		expect(
			runner.requests.map((sent) => [sent.task.id, "planRequest" in sent ? sent.planRequest : "absent"]),
		).toEqual([
			["t0001", request],
			["t0002", "absent"],
			["t0003", "absent"],
			["t0004", "absent"],
		]);
	});

	it("verifies a task and writes its report from the records when the Decider's review fails", async () => {
		await store.addTask({ title: "Unreviewed", brief: "Create done.txt" });
		const reviewer: TaskReviewer = {
			async reviewTask() {
				throw new Error("the Decider is down");
			},
			async reviewRun() {
				return { costUsd: 0, skipped: "failed", note: "no answer" };
			},
		};
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			return {};
		});
		const logged: string[] = [];

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			reviewer,
			commands: commands(["test -f done.txt"]),
			worktreesDir,
			log: (line) => logged.push(line),
		});

		expect(summary.verified).toBe(1);
		expect(logged).toContain("t0001 could not be reviewed: the Decider is down");
		expect(logged).toContain("the planner reviewed the run: no review (no answer)");
		const [saved] = (await store.read()).tasks;
		const report = git(repo, "show", `${saved?.branch}:${saved?.reportPath}`);
		expect(report).toContain("t0001 Unreviewed is done: its checks passed in a clean checkout of");
		expect(report).toContain("Sorted into major and minor by file type.");
	});
});

describe("a task chosen to fix a failing setup command (REPO-06, REPO-12)", () => {
	/** The test command setup found failing on main: nothing there makes `fixed.txt`. */
	const FIX = "test -f fixed.txt";
	const AT = "2026-09-19T10:00:00.000Z";
	let root: string;
	let repo: string;
	let worktreesDir: string;
	let store: QueueStore;
	let lines: string[];

	beforeEach(async () => {
		root = scratch("supervisor-fix-");
		repo = join(root, "repo");
		worktreesDir = join(root, "worktrees");
		initRepo(repo);
		// The blueprint as setup wrote it: the test command was left out of the file, and lint is the one gate.
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(join(repo, ".relay", "blueprint.yaml"), 'lint:\n  - "true"\n');
		store = await QueueStore.init(join(root, "state"), { repo: localRepo(repo), baseBranch: "main" });
		await writeSetupRecord(store.dir, {
			...emptySetupRecord(AT),
			base: "main",
			commit: git(repo, "rev-parse", "main"),
			verified: [{ field: "lint", command: "true", at: AT, how: "passed" }],
			unverified: [{ field: "test", command: FIX, reason: "exit 1", at: AT }],
		});
		lines = [];
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const run = (runner: TaskRunner, gates: string[] = ["true"], extra: Partial<QueueCommands> = {}) =>
		runSupervisor({
			repo,
			store,
			runner,
			commands: commands(gates, extra),
			worktreesDir,
			events: new RunEventLog(join(root, "run"), "r1"),
			log: (line) => lines.push(line),
		});

	const fixTried = () =>
		readFileSync(join(root, "run", "events.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>)
			.filter((event) => event.type === "fix.tried");

	const writesTheFix = () =>
		new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "fixed.txt"), "ok\n");
			return {};
		});

	it("is verified by its command as well as the gates, and keeps the pass as one on its branch, which is not a gate", async () => {
		const { task } = await store.addTask({
			title: "Fix the failing test found during setup",
			brief: "Make `test -f fixed.txt` pass.",
			fixes: { field: "test", command: FIX },
		});
		const runner = writesTheFix();

		const summary = await run(runner);

		expect(summary.verified).toBe(1);
		// REPO-12: the agent is held to the command, and the checks ran it after the gates, once.
		expect(runner.requests[0]?.gates).toEqual(["true", FIX]);
		const [saved] = (await store.read()).tasks;
		expect(saved?.history[0]?.gates?.map((gate) => [gate.command, gate.exitCode, gate.test])).toEqual([
			["true", 0, false],
			[FIX, 0, true],
		]);
		expect(lines.find((line) => line.startsWith(`${task.id} ✓ test`))).toContain(FIX);
		expect(lines).toContain(
			`${task.id} \`${FIX}\` passes on ${task.branch}; it becomes a check once that branch is merged`,
		);
		// A pass on the branch, not the base: still unverified, so still no gate for the other tasks.
		const record = await readSetupRecord(store.dir);
		expect(record?.verified.map((entry) => entry.command)).toEqual(["true"]);
		expect(record?.unverified).toEqual([
			{
				field: "test",
				command: FIX,
				reason: "exit 1",
				at: AT,
				passedOn: {
					task: task.id,
					branch: task.branch,
					commit: saved?.commit,
					at: expect.any(String),
					// Where the branch left main, which has not got the fix: nothing is tried again until main moves.
					baseCommit: git(repo, "rev-parse", "main"),
				},
			},
		]);
		expect(fixTried()).toEqual([
			expect.objectContaining({
				taskId: task.id,
				attempt: 1,
				field: "test",
				command: FIX,
				branch: task.branch,
				commit: saved?.commit,
				outcome: "passed",
				exitCode: 0,
				recorded: true,
			}),
		]);
		// The task's report, which is its pull request's body, says so first under Needs you.
		const report = git(repo, "show", `${task.branch}:${saved?.reportPath}`);
		expect(report).toContain(
			`## Needs you\n\n- [ ] \`${FIX}\` (test) did not pass on main when setup tried it, so it is not a gate on this machine and the tasks other than ${task.id} were verified without it: exit 1. It passes on \`${task.branch}\`, the branch of ${task.id}, and it becomes a gate once that branch is merged: the first \`relay queue run\` after that tries it before any task.`,
		);
		expect(report).toContain(`${task.id} \`${FIX}\` passes on ${task.branch}`);
	});

	it("is not verified while its command fails on its branch, even when every gate passes (REPO-12)", async () => {
		const { task } = await store.addTask({
			title: "Fix the failing test found during setup",
			brief: "Make `test -f fixed.txt` pass.",
			fixes: { field: "test", command: FIX },
		});
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "elsewhere.txt"), "not the fix\n");
			return {};
		});

		const summary = await run(runner);

		expect(summary).toMatchObject({ verified: 0, parked: 1, retried: 1 });
		const [saved] = (await store.read()).tasks;
		expect(saved?.status).toBe("parked");
		expect(saved?.history.map((entry) => [entry.outcome, entry.failingCommand])).toEqual([
			["gate_failed", FIX],
			["gate_failed", FIX],
		]);
		// The second attempt is told which command failed: the one it was chosen to fix.
		expect(runner.requests[1]?.retry?.failingCommand).toBe(FIX);
		expect(saved?.parkedReason).toContain(`Check \`${FIX}\` exited 1`);
		expect((await readSetupRecord(store.dir))?.unverified).toEqual([
			{ field: "test", command: FIX, reason: "exit 1", at: AT },
		]);
		expect(fixTried()).toEqual([]);
		expect(lines.some((line) => line.includes("passes on"))).toBe(false);
		expect(task.fixes).toEqual({ field: "test", command: FIX });
	});

	it("runs with no gate verified here, taking only the tasks that bring their own and leaving the rest queued", async () => {
		const plain = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		const fix = await store.addTask({
			title: "Fix the failing test found during setup",
			brief: "Make `test -f fixed.txt` pass.",
			fixes: { field: "test", command: FIX },
		});
		const runner = writesTheFix();

		const summary = await run(runner, []);

		expect(summary).toMatchObject({ verified: 1, parked: 0, stopReason: "drained" });
		expect(runner.requests.map((request) => [request.task.id, request.gates])).toEqual([[fix.task.id, [FIX]]]);
		expect(lines[0]).toBe(
			"no test, lint or build command is a check on this machine, so only the task chosen to fix a failing command runs, each verified by that command; 1 other task waits in the queue for a check",
		);
		const tasks = (await store.read()).tasks;
		expect(tasks.find((task) => task.id === fix.task.id)?.status).toBe("verified");
		// Refused as before: never claimed, so its attempts and history are untouched.
		expect(tasks.find((task) => task.id === plain.task.id)).toMatchObject({
			status: "queued",
			attempts: 0,
			history: [],
		});
		expect(lines).toContain(
			`${fix.task.id} \`${FIX}\` passes on ${fix.task.branch}; it becomes a check once that branch is merged`,
		);
	});

	it("still refuses a run with no gate when no task brings its own", async () => {
		await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		// A queue file edited by hand: a link that is not one gives the task no gate.
		const edited = await store.addTask({ title: "Edited by hand", brief: "Edited by hand" });
		await store.update(edited.task.id, (current) => {
			(current as unknown as Record<string, unknown>).fixes = "npm test";
		});
		const runner = writesTheFix();

		await expect(run(runner, [])).rejects.toThrow("no test, lint or build command, so no task could be verified");

		expect(runner.requests).toEqual([]);
		expect((await store.read()).tasks.map((task) => task.status)).toEqual(["queued", "queued"]);
	});

	it("keeps no pass for a task that fixes nothing, a command that is a gate already, or a link it cannot read", async () => {
		const plain = await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		const gate = await store.addTask({
			title: "Tidy lint",
			brief: "Tidy lint",
			fixes: { field: "lint", command: "true" },
		});
		const edited = await store.addTask({ title: "Edited by hand", brief: "Edited by hand" });
		// A queue file edited by hand, or written by something else: not a link to anything.
		await store.update(edited.task.id, (current) => {
			(current as unknown as Record<string, unknown>).fixes = "npm test";
		});
		const runner = new ScriptedRunner(({ cwd, task }) => {
			writeFileSync(join(cwd, `${task.slug}.txt`), "ok\n");
			return {};
		});

		const summary = await run(runner);

		expect(summary.verified).toBe(3);
		// A command that is a gate already is not run twice, and a link that is not one adds no gate.
		expect(runner.requests.map((request) => request.gates)).toEqual([["true"], ["true"], ["true"]]);
		expect(lines).toContain(
			`${gate.task.id} fixes lint \`true\`, which is a check on this machine already, so there is no pass to keep`,
		);
		expect(lines.filter((line) => line.includes("passes on"))).toEqual([]);
		expect(lines.some((line) => line.startsWith(plain.task.id) && line.includes("fixes"))).toBe(false);
		expect(fixTried()).toEqual([]);
	});
});

describe("an attempt's failure in its history", () => {
	it("keeps a long failure's first line, which the run log shows, over the end of its output", () => {
		const output = Array.from({ length: 200 }, (_, index) => `line ${index} of the browser test output`).join("\n");
		const failure = `Gate \`npm run test:browser\` exited 1 in sandbox ibx16d2m9attj4wneceg0.\n\n${output}`;
		const kept = historyDetail(failure);

		expect(kept.length).toBeLessThanOrEqual(2000);
		expect(kept.split("\n", 1)[0]).toBe("Gate `npm run test:browser` exited 1 in sandbox ibx16d2m9attj4wneceg0.");
		expect(kept).toContain("\n...\n");
		expect(kept.endsWith("line 199 of the browser test output")).toBe(true);
		expect(historyDetail("Gate `npm test` exited 1.\n\nshort")).toBe("Gate `npm test` exited 1.\n\nshort");
	});
});

describe("remote bases and publishing", () => {
	let root: string;
	let origin: string;
	let repo: string;
	let worktreesDir: string;
	let store: QueueStore;

	beforeEach(async () => {
		root = scratch("supervisor-publish-");
		origin = join(root, "origin.git");
		repo = join(root, "clone");
		worktreesDir = join(root, "worktrees");
		const seed = join(root, "seed");
		initRepo(seed);
		execFileSync("git", ["clone", "-q", "--bare", seed, origin]);
		execFileSync("git", ["clone", "-q", origin, repo]);
		configureGit(repo);
		store = await QueueStore.init(join(root, "state"), { repo: localRepo(repo), baseBranch: "origin/main" });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	function recordingPublisher(result: PullRequestRef) {
		const published: Array<{ task: Task; context: PublishContext }> = [];
		const publisher: TaskPublisher = {
			async publish(task, context) {
				await pushBranch(repo, task.branch);
				published.push({ task, context });
				return result;
			},
		};
		return { publisher, published };
	}

	it("starts task branches from the fetched remote base", async () => {
		const upstream = join(root, "upstream");
		execFileSync("git", ["clone", "-q", origin, upstream]);
		configureGit(upstream);
		writeFileSync(join(upstream, "later.txt"), "pushed after the clone\n");
		git(upstream, "add", "later.txt");
		git(upstream, "commit", "-q", "-m", "later");
		git(upstream, "push", "-q", "origin", "main");

		const worktree = join(worktreesDir, "t0001");
		expect(await ensureWorktree(repo, worktree, "relay/later", "origin/main")).toBe(true);
		expect(existsSync(join(worktree, "later.txt"))).toBe(true);
		expect(await ensureWorktree(repo, worktree, "relay/later", "origin/main")).toBe(false);
	});

	it("publishes a verified task with its report, its gate runs, its changed files and its base", async () => {
		await store.addTask({ title: "Ship it", brief: "Ship it" });
		const { publisher, published } = recordingPublisher({ number: 12, url: "https://github.com/acme/app/pull/12" });
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "shipped.txt"), "yes\n");
			return {};
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f shipped.txt"]),
			worktreesDir,
			publisher,
		});

		expect(summary.verified).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(saved?.pullRequest).toEqual({ number: 12, url: "https://github.com/acme/app/pull/12" });
		expect(published[0]?.context.baseBranch).toBe("origin/main");
		expect(published[0]?.context.gates.map((gate) => gate.command)).toEqual(["test -f shipped.txt"]);
		expect(published[0]?.context.changedFiles).toEqual(["shipped.txt"]);
		expect(published[0]?.task.status).toBe("verified");
		expect(published[0]?.task.commit).toBe(saved?.commit);
		expect(published[0]?.task.history.at(-1)?.outcome).toBe("verified");
		expect(git(origin, "rev-parse", "refs/heads/relay/ship-it~1")).toBe(saved?.commit);
		const report = git(origin, "show", `refs/heads/relay/ship-it:${saved?.reportPath}`);
		expect(report).toContain("# Run report: Ship it\n");
		// The pull request body is the report committed on the branch (D-44).
		expect(published[0]?.context.report?.trim()).toBe(report);
	});

	it("publishes work the agent committed itself", async () => {
		await store.addTask({ title: "Commit it yourself", brief: "Commit it yourself" });
		const { publisher, published } = recordingPublisher({ number: 7, url: "https://github.com/acme/app/pull/7" });
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "committed.txt"), "yes\n");
			git(cwd, "add", "committed.txt");
			git(cwd, "commit", "-q", "-m", "the agent committed this");
			return {};
		});

		await runSupervisor({
			repo,
			store,
			runner,
			commands: commands(["test -f committed.txt"]),
			worktreesDir,
			publisher,
		});

		const [saved] = (await store.read()).tasks;
		expect(saved?.status).toBe("verified");
		expect(published).toHaveLength(1);
		expect(git(origin, "log", "-1", "--format=%s", "refs/heads/relay/commit-it-yourself~1")).toBe(
			"the agent committed this",
		);
	});

	it("hands the meta-harness verifier's proof from the run to the pull request (D-99)", async () => {
		await store.addTask({ title: "Prove it", brief: "Prove it" });
		const { publisher, published } = recordingPublisher({ number: 9, url: "https://github.com/acme/app/pull/9" });
		const proof = "## Proof\n\na1 (Relay) is picked: it passes `test -f proved.txt` on a clean copy.\n";
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "proved.txt"), "yes\n");
			return { proof };
		});

		await runSupervisor({ repo, store, runner, commands: commands(["test -f proved.txt"]), worktreesDir, publisher });

		expect(published[0]?.context.proof).toBe(proof);
		const plain = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "plain.txt"), "yes\n");
			return {};
		});
		await store.addTask({ title: "No proof", brief: "No proof" });
		await runSupervisor({
			repo,
			store,
			runner: plain,
			commands: commands(["test -f plain.txt"]),
			worktreesDir,
			publisher,
		});
		expect(published[1]?.task.title).toBe("No proof");
		expect(published[1]?.context).not.toHaveProperty("proof");
	});

	it("keeps a verified task verified when publishing fails", async () => {
		await store.addTask({ title: "Offline", brief: "Offline" });
		const publisher: TaskPublisher = {
			async publish() {
				throw new Error("GitHub POST /repos/acme/app/pulls failed with 422");
			},
		};
		const runner = new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "made.txt"), "yes\n");
			return {};
		});

		await runSupervisor({ repo, store, runner, commands: commands(["test -f made.txt"]), worktreesDir, publisher });

		const [saved] = (await store.read()).tasks;
		expect(saved?.status).toBe("verified");
		expect(saved?.commit).toBeDefined();
		expect(saved?.pullRequest).toBeUndefined();
		expect(saved?.publishError).toContain("422");
	});

	it("opens no pull request for a task that changed nothing, and pushes nothing", async () => {
		await store.addTask({ title: "Already fine", brief: "Already fine" });
		let calls = 0;
		const publisher: TaskPublisher = {
			async publish() {
				calls++;
				return undefined;
			},
		};

		await runSupervisor({
			repo,
			store,
			runner: new ScriptedRunner(() => ({})),
			commands: commands(["true"]),
			worktreesDir,
			publisher,
		});

		expect(calls).toBe(0);
		const [saved] = (await store.read()).tasks;
		expect(saved?.status).toBe("parked");
		expect(git(repo, "ls-remote", "origin", "refs/heads/relay/already-fine")).toBe("");
	});
});
