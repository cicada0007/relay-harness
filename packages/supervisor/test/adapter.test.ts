import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { adaptable, describeAdaptation } from "../src/adaptation.js";
import { RunEventLog } from "../src/events.js";
import { collectReport } from "../src/report/collect.js";
import type { ReportData, ReportTask } from "../src/report/model.js";
import { adaptationLines, newModelLines } from "../src/report/render.js";
import { QueueStore } from "../src/store.js";
import { type QueueCommands, runSupervisor } from "../src/supervisor.js";
import type {
	QueueFile,
	ReleaseCheck,
	ReleasePinning,
	RunRequest,
	RunResult,
	Task,
	TaskAdaptation,
	TaskAdapter,
	TaskRelease,
	TaskRouter,
	TaskRunner,
} from "../src/types.js";
import { git, initRepo, localRepo, scratch } from "./helpers.js";

class ScriptedRunner implements TaskRunner {
	readonly requests: RunRequest[] = [];
	constructor(private readonly script: (request: RunRequest) => RunResult | Promise<RunResult>) {}
	async run(request: RunRequest): Promise<RunResult> {
		this.requests.push({ ...request, task: structuredClone(request.task) });
		return this.script(request);
	}
}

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

/** Moves every task to strong, as the adapter does for a kind that failed on fast here. */
class FakeAdapter implements TaskAdapter {
	readonly seen: Array<{ task: string; route?: string; queued: number }> = [];
	fail = false;

	async adapt(task: Task, queue: QueueFile): Promise<TaskAdaptation> {
		this.seen.push({ task: task.id, ...(task.route ? { route: task.route.model } : {}), queued: queue.tasks.length });
		if (this.fail) throw new Error("the queue file could not be read");
		return {
			tier: "strong",
			model: "faux/strong",
			table: { tier: "fast", model: "faux/fast" },
			plan: "checked",
			subagentDepth: 1,
			checks: { requestCheck: true, deciderAtDone: false },
			reasons: {
				tier: "strong tier: tasks like this passed 3 of 10 times on fast here",
				plan: "checked plan: tasks like this passed 3 of 10 times on fast here",
				subagentDepth:
					"sub-agents one level deep: tasks like this cost $0.80 on strong here, close to this task's $1.00 limit",
				checks: "checks: the request check: this run has no Decider to look",
			},
			evidence: {
				kind: "code",
				source: "queue.json",
				minSample: 5,
				tiers: { fast: { sample: 10, verified: 3, known: true } },
			},
			arch: { version: 3, hash: "c".repeat(64) },
			adaptedAt: 7,
		};
	}
}

/** Records the model each pin names, so the order of the adapter and the pin shows. */
class RecordingPinning implements ReleasePinning {
	readonly enforced = false;
	readonly models: string[] = [];
	async pin(task: Task, attempt: number): Promise<TaskRelease> {
		this.models.push(task.route?.model ?? "none");
		return {
			id: "r1",
			version: "0.6.121",
			build: "release-0.6.121",
			catalog: { source: "bundled", pricesAsOf: "2026-10-01" },
			lessons: { count: 0, sha256: "a".repeat(64), hash: `sha256:${"a".repeat(64)}`, mode: "on" },
			pinnedAt: 1,
			attempt,
		};
	}
	check(): ReleaseCheck | undefined {
		return undefined;
	}
}

function commands(gates: string[]): QueueCommands {
	return { initialize: [], maintenance: [], gates };
}

describe("D-92: the adapter fits each task before its first attempt", () => {
	let root: string;
	let repo: string;
	let worktreesDir: string;
	let store: QueueStore;

	beforeEach(async () => {
		root = scratch("adapter-");
		repo = join(root, "repo");
		worktreesDir = join(root, "worktrees");
		initRepo(repo);
		store = await QueueStore.init(join(root, "state"), { repo: localRepo(repo), baseBranch: "main" });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const writesDone = () =>
		new ScriptedRunner(({ cwd }) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			return {};
		});

	it("fits a task after routing and before the pin, so the session and the pin name the adapter's model", async () => {
		await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		const adapter = new FakeAdapter();
		const pinning = new RecordingPinning();
		const runner = writesDone();
		const events = new RunEventLog(join(root, "run"), "run-1");
		const lines: string[] = [];

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			router,
			adapter,
			release: pinning,
			commands: commands(["test -f done.txt"]),
			worktreesDir,
			events,
			log: (line) => lines.push(line),
		});

		expect(summary.verified).toBe(1);
		// Routing came first: the adapter saw the table's model, and the queue's own records.
		expect(adapter.seen).toEqual([{ task: "t0001", route: "faux/fast", queued: 1 }]);
		expect(pinning.models).toEqual(["faux/strong"]);
		expect(runner.requests[0]?.task.route).toMatchObject({
			tier: "strong",
			model: "faux/strong",
			row: "small-low-risk",
		});
		expect(runner.requests[0]?.task.adaptation?.plan).toBe("checked");
		const [saved] = (await store.read()).tasks;
		expect(saved?.adaptation).toMatchObject({ tier: "strong", model: "faux/strong", subagentDepth: 1 });
		expect(saved?.route).toMatchObject({ tier: "strong", model: "faux/strong", policyVersion: "abc123def456" });
		expect(lines).toContain(`t0001 fitted: ${describeAdaptation(saved?.adaptation as TaskAdaptation)}`);
		const logged = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		const types = logged.map((event) => event.type);
		expect(types.indexOf("route.assigned")).toBeLessThan(types.indexOf("task.adapted"));
		expect(logged.find((event) => event.type === "task.adapted")).toMatchObject({
			taskId: "t0001",
			tier: "strong",
			model: "faux/strong",
			from: { tier: "fast", model: "faux/fast" },
			plan: "checked",
			subagentDepth: 1,
			checks: { requestCheck: true, deciderAtDone: false },
			reasons: { tier: "strong tier: tasks like this passed 3 of 10 times on fast here" },
		});
	});

	it("fits a task once: its retry keeps what its first attempt started with", async () => {
		await store.addTask({ title: "Make it pass", brief: "Make it pass" });
		const adapter = new FakeAdapter();
		const runner = new ScriptedRunner(({ cwd, attempt }) => {
			writeFileSync(join(cwd, attempt === 1 ? "first.txt" : "pass.txt"), "ok\n");
			return {};
		});

		const summary = await runSupervisor({
			repo,
			store,
			runner,
			router,
			adapter,
			commands: commands(["test -f pass.txt"]),
			worktreesDir,
		});

		expect(summary).toMatchObject({ verified: 1, retried: 1 });
		expect(adapter.seen).toHaveLength(1);
		expect(runner.requests.map((request) => request.task.route?.model)).toEqual(["faux/strong", "faux/strong"]);
	});

	it("leaves a task as routed when the adapter fails", async () => {
		await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
		const adapter = new FakeAdapter();
		adapter.fail = true;
		const lines: string[] = [];

		const summary = await runSupervisor({
			repo,
			store,
			runner: writesDone(),
			router,
			adapter,
			commands: commands(["test -f done.txt"]),
			worktreesDir,
			log: (line) => lines.push(line),
		});

		expect(summary.verified).toBe(1);
		const [saved] = (await store.read()).tasks;
		expect(saved?.adaptation).toBeUndefined();
		expect(saved?.route?.model).toBe("faux/fast");
		expect(lines).toContain(
			"t0001 could not be fitted by the adapter, so it runs as routed: the queue file could not be read",
		);
	});

	it("says in the task's report how it was fitted, and nothing without the adapter", async () => {
		const reportOf = async (withAdapter: boolean) => {
			const { task } = await store.addTask({ title: `Create done ${withAdapter}`, brief: "Create done.txt" });
			await runSupervisor({
				repo,
				store,
				runner: writesDone(),
				router,
				...(withAdapter ? { adapter: new FakeAdapter() } : {}),
				commands: commands(["test -f done.txt"]),
				worktreesDir,
				events: new RunEventLog(join(root, `run-${withAdapter}`), "run-1"),
			});
			const saved = (await store.read()).tasks.find((each) => each.id === task.id);
			return git(repo, "show", `${saved?.branch}:${saved?.reportPath}`);
		};

		const adapted = await reportOf(true);
		expect(adapted).toContain(
			"\nAdapter: strong tier: tasks like this passed 3 of 10 times on fast here; checked plan: tasks like this passed 3 of 10 times on fast here; sub-agents one level deep: tasks like this cost $0.80 on strong here, close to this task's $1.00 limit; checks: the request check: this run has no Decider to look.\n",
		);
		// The spend table names the model the task worked on.
		expect(adapted).toMatch(/\| faux\/strong \| worker, strong tier \|/u);
		expect(await reportOf(false)).not.toContain("Adapter");
	});

	it("never fits a task that has started", () => {
		const base: Task = {
			id: "t0001",
			slug: "s",
			title: "t",
			brief: "b",
			source: { kind: "text" },
			priority: "normal",
			seq: 1,
			status: "queued",
			attempts: 0,
			maxAttempts: 2,
			branch: "relay/s",
			budgets: { turns: 80 },
			history: [],
			createdAt: 0,
			updatedAt: 0,
		};
		const route = {
			tier: "fast" as const,
			row: "r",
			reviewAtDone: false,
			model: "m",
			decider: "d",
			policyVersion: "p",
			routedAt: 1,
		};
		expect(adaptable(base)).toBe(false);
		expect(adaptable({ ...base, route })).toBe(true);
		expect(adaptable({ ...base, route, sessionFile: "/s.jsonl" })).toBe(false);
		expect(
			adaptable({ ...base, route, history: [{ attempt: 1, startedAt: 0, finishedAt: 1, outcome: "interrupted" }] }),
		).toBe(false);
	});
});

describe("the report's adapter and new-model lines", () => {
	const data = (tasks: Partial<ReportTask>[], extra: Partial<ReportData> = {}): ReportData =>
		({ tasks, ...extra }) as ReportData;

	it("is one line a fitted task, named when the report covers several", () => {
		expect(
			adaptationLines(data([{ id: "t0001", adaptation: ["strong tier: x", "single run: y"] }, { id: "t0002" }])),
		).toEqual(["Adapter for t0001: strong tier: x; single run: y."]);
		expect(adaptationLines(data([{ id: "t0001", adaptation: ["fast tier: z"] }], { branch: "relay/a" }))).toEqual([
			"Adapter: fast tier: z.",
		]);
	});

	it("says each new model routing waits to use, from the run's start", async () => {
		expect(newModelLines(data([], { newModels: ["anthropic/claude-sonnet-6"] }))).toEqual([
			"New model: anthropic/claude-sonnet-6. Relay will use it after it passes the exam.",
		]);
		expect(newModelLines(data([]))).toEqual([]);
		const collected = await collectReport({
			events: [
				{ type: "run.started", modelWatch: { waiting: ["anthropic/claude-sonnet-6", 3, "nameless"] } },
				{ type: "run.finished", stopReason: "drained" },
			],
			repo: "/nowhere",
			repoName: "acme/lib",
			runId: "run-1",
			baseBranch: "main",
			tasks: [],
			startedAt: 0,
			finishedAt: 1,
		});
		expect(collected.newModels).toEqual(["anthropic/claude-sonnet-6"]);
	});
});
