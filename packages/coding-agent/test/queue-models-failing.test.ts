/**
 * A QUEUED TASK WHOSE MODEL CALLS KEEP FAILING (25 Nov 2026). A live `relay queue run` said "● Working" for 18 minutes
 * while every call to Relay's models failed, and the task's log said nothing. The queue's runner drives a real headless
 * session through the Relay provider to a stand-in gateway on 127.0.0.1 that fails every call, so nothing is paid and
 * nothing leaves the machine: the log says it once per streak, the quiet run and `relay status` say the task waits, and
 * the try stops at the bound with rewrite 8's words.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setBedrockProviderModule } from "@relay/ai";
import { QueueStore, RunEventLog, readTaskLog, runDirFor, runSupervisor, type Task } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bedrockProviderModule } from "../../ai/src/bedrock-provider.js";
import { type FakeGateway, startFakeGateway } from "../../ai/test/relay-gateway-fake.js";
import { QuietRunProgress } from "../src/cli/queue-run-quiet.js";
import { logLinesOfRecords } from "../src/cli/task-log.js";
import { readRunEvents } from "../src/cli/task-ports.js";
import { formatRows, taskRow } from "../src/cli/task-words.js";
import type { ModelsTrouble } from "../src/core/queue/models-trouble.js";
import { QueueTaskRunner } from "../src/core/queue/task-runner.js";
import { taskViewFromRecords } from "../src/core/tasks/from-records.js";
import { taskEventsOfLog } from "../src/core/tasks/log.js";
import { reduceTaskEvents } from "../src/core/tasks/reduce.js";
import type { TaskView } from "../src/core/tasks/view.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** What the gateway answered in the live run: a 500 the client could not read (read as a service error since 25 Nov). */
const UNREADABLE = {
	kind: "error" as const,
	status: 500,
	body: { message: 'JSON Parse error: Unexpected identifier "error". Deserialization error' },
};

describe("a queued task whose model calls keep failing", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let stateDir: string;
	let gateway: FakeGateway;
	let store: QueueStore;
	const saved: Record<string, string | undefined> = {};

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "relay-models-failing-"));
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
		mkdirSync(join(agentDir, "relay-account"), { recursive: true });
		// The chat's retry, with waits short enough for a test: the streak is many calls long in well under a second.
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ retry: { enabled: true, maxRetries: 10, baseDelayMs: 5, maxDelayMs: 10 } }),
		);
		writeFileSync(
			join(agentDir, "relay-account", "account.json"),
			JSON.stringify({
				server: "http://127.0.0.1:9",
				producerId: "producer:test",
				token: "stand-in",
				githubLogin: null,
			}),
		);
		gateway = await startFakeGateway();
		setBedrockProviderModule(bedrockProviderModule);
		for (const [name, value] of [
			["RELAY_MODELS", "1"],
			["RELAY_MODELS_URL", gateway.base],
			["AWS_BEDROCK_FORCE_HTTP1", "1"],
		] as const) {
			saved[name] = process.env[name];
			process.env[name] = value;
		}
		store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
	});

	afterEach(async () => {
		for (const [name, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		await gateway.close();
		rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 });
	});

	async function run(said: Array<ModelsTrouble | undefined>, stopMs: number, lines: string[]): Promise<Task> {
		const events = new RunEventLog(runDirFor(stateDir, "r1"), "r1", Date.now, { queueDir: stateDir });
		const progress = new QuietRunProgress({ say: (line) => lines.push(line), view: boardView });
		await runSupervisor({
			repo,
			store,
			runner: new QueueTaskRunner({
				agentDir,
				sessionDir: join(stateDir, "sessions"),
				model: "relay/glm-4.7",
				limits: { gateRetries: 1 },
				detectStuck: false,
				requestCheck: false,
				// As `relay queue run` wires it: the quiet run hears what the runner says.
				onModels: (task, trouble) => {
					said.push(trouble);
					progress.models(task, trouble);
				},
				modelsFailingStopMs: stopMs,
			}),
			commands: { initialize: [], maintenance: [], gates: ["false"] },
			worktreesDir: join(root, "worktrees"),
			events,
			onTaskEvent: (task, event) => progress.taskEvent(task, event),
		});
		const [task] = (await store.read()).tasks;
		if (!task) throw new Error("no task");
		return task;
	}

	async function boardView(taskId: string): Promise<TaskView | undefined> {
		const queue = await store.read();
		const task = queue.tasks.find((each) => each.id === taskId);
		if (!task) return undefined;
		const log = await readTaskLog(stateDir, task.id).catch(() => []);
		return taskViewFromRecords({
			task,
			repo: { name: "repo" },
			events: readRunEvents(stateDir),
			outcomes: [],
			...(log.length > 0 ? { log } : {}),
		});
	}

	it("says it once per streak, says the task waits, and stops at the bound with what failed and what is kept", async () => {
		gateway.answer = () => UNREADABLE;
		await store.addTask({ title: "Make slug() drop punctuation", brief: "Make slug() drop punctuation" });
		const said: Array<ModelsTrouble | undefined> = [];
		const lines: string[] = [];

		const task = await run(said, 400, lines);

		// Many calls failed; the log says so once.
		expect(gateway.requests.filter((request) => request.slug).length).toBeGreaterThan(3);
		const failing = readRunEvents(stateDir).filter((event) => event.type === "models.failing");
		expect(failing).toHaveLength(1);
		expect(failing[0]).toMatchObject({ who: "Relay's models", reason: "server errors" });
		expect(logLinesOfRecords(readRunEvents(stateDir), task.id).map((line) => line.text)).toContain(
			"Relay's models aren't answering (server errors) · trying again",
		);
		expect(said.filter(Boolean)).toHaveLength(1);
		// Stopped, final: not tried again, with rewrite 8's cause and one next step.
		expect(task.status).toBe("parked");
		expect(task.attempts).toBe(1);
		expect(task.stop).toMatchObject({ kind: "provider", next: `relay retry ${task.slug}` });
		expect(task.stop?.branch).toBeUndefined();
		expect(task.stop?.cause).toBe(
			"Relay's models kept failing (server errors) for 1 minute. Nothing was charged for the failed calls.",
		);
		expect(lines).toEqual([
			"● Working: Make slug() drop punctuation",
			"○ Waiting: Relay's models aren't answering · trying again",
			"✗ Make slug() drop punctuation · not done: Relay's models kept failing (server errors) for 1 minute. Nothing was charged for the failed calls.",
			`  Nothing was changed; main is untouched. → relay retry ${task.slug}`,
		]);
	});

	// Its run may take up to 60 s (below); under the full suite's load it needs more than the default 30 s test timeout.
	it("says the task works again once a call answers, and the streak goes on no longer", {
		timeout: 90_000,
	}, async () => {
		gateway.answer = (_slug, nth) => (nth < 3 ? UNREADABLE : { kind: "text", text: "Done." });
		await store.addTask({ title: "Make slug() drop punctuation", brief: "Make slug() drop punctuation" });
		const said: Array<ModelsTrouble | undefined> = [];
		const lines: string[] = [];

		await run(said, 60_000, lines);

		expect(said).toEqual([{ who: "Relay's models", reason: "server errors" }, undefined]);
		const types = readRunEvents(stateDir)
			.map((event) => event.type)
			.filter((type) => type.startsWith("models."));
		expect(types).toEqual(["models.failing", "models.answering"]);
		expect(lines.slice(0, 3)).toEqual([
			"● Working: Make slug() drop punctuation",
			"○ Waiting: Relay's models aren't answering · trying again",
			"● Working: Make slug() drop punctuation",
		]);
	});
});

describe("relay status while the calls fail", () => {
	const at = Date.UTC(2026, 10, 25, 9, 0);
	const seed: TaskView = {
		id: "t0001",
		name: "make-slug",
		title: "Make slug() drop punctuation",
		repo: "shop",
		branch: "relay/make-slug",
		state: "running",
		arms: [],
		requirements: [],
		times: { createdAt: at, startedAt: at, updatedAt: at },
	};
	const entry = (seq: number, line: Record<string, unknown>) =>
		({ seq, at: at + seq * 60_000, taskId: "t0001", actor: "relay", attempt: 1, ...line }) as never;

	it("shows the task waiting, then working again once a call answers", () => {
		const failing = [
			entry(1, { kind: "state", state: "running" }),
			entry(2, { kind: "models-failing", who: "Relay's models", reason: "server errors" }),
		];
		const waiting = reduceTaskEvents(seed, taskEventsOfLog(failing));
		expect(waiting).toMatchObject({ phase: "models-failing", modelsDown: { who: "Relay's models" } });
		const row = taskRow(waiting, at + 18 * 60_000, (ms) => new Date(ms).toISOString().slice(11, 16));
		expect(formatRows([row], 140)[0]).toContain(
			"○ Make slug() drop punctuation  waiting · Relay's models aren't answering · trying again",
		);
		const answered = reduceTaskEvents(
			seed,
			taskEventsOfLog([...failing, entry(3, { kind: "models-answering", failedMs: 60_000 })]),
		);
		expect(answered.phase).toBeUndefined();
		expect(answered.modelsDown).toBeUndefined();
		expect(taskRow(answered, at + 18 * 60_000, () => "").detail).toBe("working · 18m 00s");
	});
});
