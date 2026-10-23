import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RunEventLog } from "../src/events.js";
import type { ReportData, ReportTask } from "../src/report/model.js";
import { releaseLines } from "../src/report/render.js";
import { QueueStore } from "../src/store.js";
import { type QueueCommands, runSupervisor, type SupervisorOptions } from "../src/supervisor.js";
import type {
	ReleaseCheck,
	ReleasePinning,
	RunRequest,
	RunResult,
	Task,
	TaskRelease,
	TaskRouter,
	TaskRunner,
} from "../src/types.js";
import { git, initRepo, localRepo, scratch } from "./helpers.js";

class ScriptedRunner implements TaskRunner {
	readonly requests: RunRequest[] = [];
	constructor(private readonly script: (request: RunRequest) => RunResult | Promise<RunResult>) {}
	async run(request: RunRequest): Promise<RunResult> {
		this.requests.push(request);
		return this.script(request);
	}
}

/** Stands in for the queue's pinning: this process is `version`, which a test changes as an update would. */
class FakePinning implements ReleasePinning {
	version = "0.6.121";
	readonly pins: Array<{ task: string; attempt: number; model?: string }> = [];
	readonly checks: string[] = [];
	fail = false;

	constructor(readonly enforced: boolean) {}

	get build(): string {
		return `release-${this.version}`;
	}

	async pin(task: Task, attempt: number): Promise<TaskRelease> {
		if (this.fail) {
			throw new Error("the lessons folder is not writable");
		}
		this.pins.push({ task: task.id, attempt, ...(task.route ? { model: task.route.model } : {}) });
		return {
			id: `id-${this.version}`,
			version: this.version,
			build: this.build,
			arch: { version: 2, hash: "c".repeat(64) },
			catalog: { source: "bundled", pricesAsOf: "2026-10-01" },
			lessons: { count: 2, sha256: "a".repeat(64), hash: `sha256:${"a".repeat(64)}`, mode: "on" },
			pinnedAt: 1,
			attempt,
		};
	}

	check(task: Task, release: TaskRelease): ReleaseCheck | undefined {
		this.checks.push(task.id);
		if (release.version === this.version && release.build === this.build) {
			return undefined;
		}
		return {
			reason: `it started on Relay ${release.version} and this is Relay ${this.version}, so it waits`,
			running: { version: this.version, build: this.build },
		};
	}
}

const router: TaskRouter = {
	async route() {
		return {
			route: {
				tier: "fast",
				row: "small-low-risk",
				reviewAtDone: false,
				model: "faux/worker",
				decider: "faux/decider",
				policyVersion: "abc123def456",
				routedAt: 1,
			},
			costUsd: 0,
		};
	},
};

function commands(gates: string[]): QueueCommands {
	return { initialize: [], maintenance: [], gates };
}

/** Commit hashes, times and counts differ between two runs of the same work; nothing else may. */
function masked(text: string): string {
	return text.replace(/[0-9a-f]{7,40}/gu, "<sha>").replace(/\d+/gu, "N");
}

describe("D-88: each task is pinned to the release it started with", () => {
	let root: string;
	let repo: string;
	let worktreesDir: string;
	let store: QueueStore;

	beforeEach(async () => {
		root = scratch("release-pin-");
		repo = join(root, "repo");
		worktreesDir = join(root, "worktrees");
		initRepo(repo);
		store = await QueueStore.init(join(root, "state"), { repo: localRepo(repo), baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	/** Attempt 1 fails the gate and attempt 2 passes it; `between` runs as attempt 1 ends, as an update would. */
	function failsOnce(between: () => void = () => {}): ScriptedRunner {
		return new ScriptedRunner(({ cwd, attempt, task }) => {
			writeFileSync(join(cwd, `${task.id}-try-${attempt}.txt`), "x\n");
			if (attempt === 1) {
				between();
			} else {
				writeFileSync(join(cwd, "pass.txt"), "ok\n");
			}
			return {};
		});
	}

	it("pins a task when its first attempt starts, after routing, and checks its retry against the pin", async () => {
		await store.addTask({ title: "Make it pass", brief: "Make it pass" });
		const pinning = new FakePinning(true);

		const summary = await runSupervisor({
			repo,
			store,
			runner: failsOnce(),
			router,
			release: pinning,
			commands: commands(["test -f pass.txt"]),
			worktreesDir,
		});

		expect(summary).toMatchObject({ verified: 1, retried: 1, parked: 0 });
		// Routing came first, so the pin names the task's model.
		expect(pinning.pins).toEqual([{ task: "t0001", attempt: 1, model: "faux/worker" }]);
		expect(pinning.checks).toEqual(["t0001"]);
		const [saved] = (await store.read()).tasks;
		expect(saved?.release).toMatchObject({ version: "0.6.121", attempt: 1 });
		expect(saved?.release?.mismatches).toBeUndefined();
		expect(saved?.release?.held).toBeUndefined();
	});

	it("while not enforced only records a different release: the run, its log and its report are what they were", async () => {
		const run = async (pinning?: FakePinning) => {
			const dir = scratch("release-pin-off-");
			const runRepo = join(dir, "repo");
			initRepo(runRepo);
			const runStore = await QueueStore.init(join(dir, "state"), { repo: localRepo(runRepo), baseBranch: "main" });
			await runStore.addTask({ title: "Make it pass", brief: "Make it pass" });
			const events = new RunEventLog(join(dir, "run"), "run-1");
			const lines: string[] = [];
			const options: SupervisorOptions = {
				repo: runRepo,
				store: runStore,
				runner: failsOnce(() => {
					if (pinning) pinning.version = "0.6.122";
				}),
				router,
				...(pinning ? { release: pinning } : {}),
				commands: commands(["test -f pass.txt"]),
				worktreesDir: join(dir, "worktrees"),
				events,
				log: (line) => lines.push(line),
			};
			const summary = await runSupervisor(options);
			const [task] = (await runStore.read()).tasks;
			const report = task?.reportPath ? git(runRepo, "show", `${task.branch}:${task.reportPath}`) : "";
			const types = readFileSync(events.file, "utf8")
				.trim()
				.split("\n")
				.map((line) => (JSON.parse(line) as { type: string }).type);
			rmSync(dir, { recursive: true, force: true });
			return { summary, lines: lines.map(masked), report: masked(report), types, task };
		};

		const without = await run();
		const pinning = new FakePinning(false);
		const recorded = await run(pinning);

		expect(recorded.summary).toEqual(without.summary);
		expect(recorded.types).toEqual(without.types);
		expect(recorded.lines).toEqual(without.lines);
		expect(recorded.report).toEqual(without.report);
		expect(recorded.report).not.toContain("Release:");
		expect(recorded.task?.status).toBe("verified");
		// Only the record says what happened.
		expect(recorded.task?.release).toMatchObject({ version: "0.6.121", attempt: 1 });
		expect(recorded.task?.release?.mismatches).toEqual([
			{ attempt: 2, at: expect.any(Number), version: "0.6.122", build: "release-0.6.122" },
		]);
		expect(recorded.task?.release?.held).toBeUndefined();
		expect(without.task?.release).toBeUndefined();
	});

	it("while enforced holds a task whose retry would run on another release, and its dependents wait for it", async () => {
		const { task } = await store.addTask({ title: "Make it pass", brief: "Make it pass" });
		const { task: after } = await store.addTask({ title: "Build on it", brief: "Build on it", dependsOn: task.id });
		const pinning = new FakePinning(true);
		const events = new RunEventLog(join(root, "run"), "run-1");
		const lines: string[] = [];
		const runner = failsOnce(() => {
			pinning.version = "0.6.122";
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			router,
			release: pinning,
			commands: commands(["test -f pass.txt"]),
			worktreesDir,
			events,
			log: (line) => lines.push(line),
		});

		expect(summary).toMatchObject({ verified: 0, parked: 1, retried: 1 });
		expect(runner.requests.map((request) => request.attempt)).toEqual([1]);
		const queue = await store.read();
		const held = queue.tasks.find((each) => each.id === task.id);
		const reason = "it started on Relay 0.6.121 and this is Relay 0.6.122, so it waits";
		expect(held).toMatchObject({ status: "parked", parkedReason: reason, attempts: 1, maxAttempts: 2 });
		expect(held?.history.at(-1)).toMatchObject({ attempt: 2, outcome: "interrupted", detail: reason });
		expect(held?.release?.held).toBe(reason);
		expect(held?.release?.mismatches).toHaveLength(1);
		expect(lines).toContain(`${task.id} set aside: ${reason}`);
		const logged = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; taskId?: string; reason?: string });
		expect(logged.map((event) => event.type)).toEqual(
			expect.arrayContaining(["release.pinned", "release.held", "task.parked"]),
		);
		// The pinned event names the release, relay.arch included, and never the lessons themselves.
		expect(logged.find((event) => event.type === "release.pinned")).toMatchObject({
			releaseId: "id-0.6.121",
			arch: { version: 2, hash: "c".repeat(64) },
			lessons: { count: 2 },
		});
		expect(logged.find((event) => event.type === "task.parked")?.reason).toBe(reason);
		// Held, not given up on: the task built on it neither parks nor moves onto the base (D-74).
		const waiting = queue.tasks.find((each) => each.id === after.id);
		expect(waiting).toMatchObject({ status: "queued", dependsOn: task.id });
		expect(waiting?.passedOver).toBeUndefined();

		// A person sends it on: its attempt was not spent, and it is pinned again to the Relay that runs it now.
		const retried = await store.retryTask(task.id);
		expect(retried).toMatchObject({ status: "queued", attempts: 1, maxAttempts: 2 });
		expect(retried.release).toBeUndefined();
		expect(retried.lastFailure).toBe(held?.lastFailure);

		const again = await runSupervisor({
			repo,
			store,
			runner,
			router,
			release: pinning,
			commands: commands(["test -f pass.txt"]),
			worktreesDir,
		});

		expect(again.verified).toBe(2);
		expect(pinning.pins.map((pin) => pin.attempt)).toEqual([1, 2, 1]);
		const done = (await store.read()).tasks;
		expect(done.find((each) => each.id === task.id)).toMatchObject({ status: "verified", attempts: 2 });
		expect(done.find((each) => each.id === task.id)?.release).toMatchObject({ version: "0.6.122", attempt: 2 });
		expect(done.find((each) => each.id === after.id)).toMatchObject({ status: "verified" });
	});

	it("checks an attempt a stopped run resumes as well (D-40)", async () => {
		const { task } = await store.addTask({ title: "Make it pass", brief: "Make it pass" });
		const pinning = new FakePinning(true);
		// DASH-10: a pause comes with the queue's own, so the run claims nothing more.
		const paused = new ScriptedRunner(async () => {
			await store.pause();
			return { paused: "" };
		});

		await runSupervisor({
			repo,
			store,
			runner: paused,
			router,
			release: pinning,
			commands: commands(["true"]),
			worktreesDir,
		});
		expect((await store.read()).tasks[0]).toMatchObject({ status: "queued", attempts: 0 });

		await store.resume();
		pinning.version = "0.6.122";
		const resumed = new ScriptedRunner(() => ({}));
		const summary = await runSupervisor({
			repo,
			store,
			runner: resumed,
			router,
			release: pinning,
			commands: commands(["true"]),
			worktreesDir,
		});

		expect(summary.parked).toBe(1);
		expect(resumed.requests).toHaveLength(0);
		const [held] = (await store.read()).tasks;
		expect(held).toMatchObject({ status: "parked", attempts: 0, maxAttempts: 2 });
		expect(held?.release?.mismatches).toEqual([
			{ attempt: 1, at: expect.any(Number), version: "0.6.122", build: "release-0.6.122" },
		]);
		const retried = await store.retryTask(task.id);
		expect(retried).toMatchObject({ status: "queued", attempts: 0, maxAttempts: 2 });
	});

	it("names the release in the task's report and pull request body only while enforced", async () => {
		const reportOf = async (enforced: boolean) => {
			const { task } = await store.addTask({ title: `Create done ${enforced}`, brief: "Create done.txt" });
			await runSupervisor({
				repo,
				store,
				runner: new ScriptedRunner(({ cwd }) => {
					writeFileSync(join(cwd, "done.txt"), "ok\n");
					return {};
				}),
				release: new FakePinning(enforced),
				commands: commands(["test -f done.txt"]),
				worktreesDir,
			});
			const saved = (await store.read()).tasks.find((each) => each.id === task.id);
			return git(repo, "show", `${saved?.branch}:${saved?.reportPath}`);
		};

		expect(await reportOf(true)).toContain(
			"\nRelease: Relay 0.6.121, build release-0.6.121, architecture version 2 (sha256 cccccccccccc), 2 lessons (sha256 aaaaaaaaaaaa).\n",
		);
		expect(await reportOf(false)).not.toContain("Release:");
	});

	it("never stops a task for a pin that cannot be made", async () => {
		await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		const pinning = new FakePinning(true);
		pinning.fail = true;
		const lines: string[] = [];

		const summary = await runSupervisor({
			repo,
			store,
			runner: new ScriptedRunner(({ cwd }) => {
				writeFileSync(join(cwd, "done.txt"), "ok\n");
				return {};
			}),
			release: pinning,
			commands: commands(["test -f done.txt"]),
			worktreesDir,
			log: (line) => lines.push(line),
		});

		expect(summary.verified).toBe(1);
		expect((await store.read()).tasks[0]?.release).toBeUndefined();
		expect(lines).toContain(
			"t0001 could not be pinned to this release of Relay, so it runs unpinned: the lessons folder is not writable",
		);
	});

	it("keeps the retry of a task that was parked for anything else as it was, and pins it again", async () => {
		const { task } = await store.addTask({ title: "Impossible", brief: "Impossible" });
		const pinning = new FakePinning(true);
		await runSupervisor({
			repo,
			store,
			runner: new ScriptedRunner(({ cwd, attempt }) => {
				writeFileSync(join(cwd, `try-${attempt}.txt`), "x\n");
				return {};
			}),
			release: pinning,
			commands: commands(["false"]),
			worktreesDir,
		});
		const parked = (await store.read()).tasks[0];
		expect(parked).toMatchObject({ status: "parked", attempts: 2 });
		expect(parked?.release?.held).toBeUndefined();

		const retried = await store.retryTask(task.id);

		expect(retried).toMatchObject({ status: "queued", maxAttempts: 3 });
		expect(retried.lastFailure).toContain("A person sent the task back for another attempt.");
		expect(retried.release).toBeUndefined();
	});
});

describe("releaseLines", () => {
	const task = (id: string, release?: ReportTask["release"]): ReportTask =>
		({ id, ...(release ? { release } : {}) }) as ReportTask;
	const data = (tasks: ReportTask[]): ReportData => ({ tasks }) as ReportData;
	const one = {
		version: "0.6.121",
		build: "v0.6.121-3-g4eb70c6",
		lessons: 1,
		lessonsHash: `sha256:${"b".repeat(64)}`,
	};

	it("is one line when every task ran on one release, and one per release otherwise", () => {
		expect(releaseLines(data([task("t0001", one)]))).toEqual([
			"Release: Relay 0.6.121, build v0.6.121-3-g4eb70c6, 1 lesson (sha256 bbbbbbbbbbbb).",
		]);
		expect(
			releaseLines(data([task("t0001", one), task("t0002", { ...one, version: "0.6.122" }), task("t0003", one)])),
		).toEqual([
			"Release: Relay 0.6.121, build v0.6.121-3-g4eb70c6, 1 lesson (sha256 bbbbbbbbbbbb), for t0001, t0003.",
			"Release: Relay 0.6.122, build v0.6.121-3-g4eb70c6, 1 lesson (sha256 bbbbbbbbbbbb), for t0002.",
		]);
		expect(releaseLines(data([task("t0001")]))).toEqual([]);
	});

	it("names relay.arch's version and hash when the pin does (D-91)", () => {
		const arch = { ...one, arch: { version: 7, hash: "d".repeat(64) } };
		expect(releaseLines(data([task("t0001", arch)]))).toEqual([
			"Release: Relay 0.6.121, build v0.6.121-3-g4eb70c6, architecture version 7 (sha256 dddddddddddd), 1 lesson (sha256 bbbbbbbbbbbb).",
		]);
		// A pin made before relay.arch joined the release says nothing of it, and gets a line of its own.
		expect(releaseLines(data([task("t0001", arch), task("t0002", one)]))).toEqual([
			"Release: Relay 0.6.121, build v0.6.121-3-g4eb70c6, architecture version 7 (sha256 dddddddddddd), 1 lesson (sha256 bbbbbbbbbbbb), for t0001.",
			"Release: Relay 0.6.121, build v0.6.121-3-g4eb70c6, 1 lesson (sha256 bbbbbbbbbbbb), for t0002.",
		]);
	});
});
