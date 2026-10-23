/**
 * D-88: every queue task is pinned to the Relay release and lessons it started with. The identity, the lessons file,
 * the catalogue entry of the task's model, a pinned session's subagents, and attempts driven through the supervisor and
 * real headless sessions against the faux provider.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type Api,
	type FauxProviderRegistration,
	type FauxResponseFactory,
	fauxAssistantMessage,
	MODEL_PRICES_AS_OF,
	type Model,
	registerFauxProvider,
} from "@relay/ai";
import { QueueStore, type RunRequest, runSupervisor, type Task, type TaskRunner } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ENV_AGENT_DIR, VERSION } from "../src/config.js";
import type { AgentSession } from "../src/core/agent-session.js";
import { AgentSessionRuntime, type AgentSessionServices } from "../src/core/agent-session-runtime.js";
import { relayArch } from "../src/core/arch/arch.js";
import { prepareStore } from "../src/core/learning/proposals.js";
import type { ModelCatalogView } from "../src/core/model-catalog-cache.js";
import {
	applyPinnedModel,
	canonicalJson,
	catalogIdentity,
	describeReleaseHold,
	lessonsSnapshot,
	NO_LESSONS_HASH,
	PIN_TASK_RELEASE_DEFAULT,
	pinnedLessonsPath,
	pinnedModelEntry,
	pinTaskReleaseEnabled,
	QueueReleasePinning,
	type RunningRelease,
	readLessonsSnapshot,
	runningArch,
	runningRelease,
	withoutUnshownRelease,
} from "../src/core/queue/task-release.js";
import { QueueTaskRunner } from "../src/core/queue/task-runner.js";
import { listActiveLessons } from "../src/core/refinement/learning-store.js";
import { type HarnessEntry, type HarnessState, saveHarnessState } from "../src/core/refinement/refinement.js";
import type { CreateRlmSubagentRuntimeOptions } from "../src/core/rlm-runtime.js";
import { SessionManager } from "../src/core/session-manager.js";
import { createHarness } from "./suite/harness.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function lesson(id: string, content: string): HarnessEntry {
	return {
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
}

function lessons(...entries: HarnessEntry[]): HarnessState {
	return {
		schema: 1,
		entries: {
			prompt: {},
			memory: Object.fromEntries(entries.map((entry) => [entry.id, entry])),
			skill: {},
			subagent: {},
		},
		refinements: [],
	};
}

function view(models: Model<Api>[], extra: Partial<ModelCatalogView> = {}): ModelCatalogView {
	return {
		models,
		downloaded: false,
		pricesAsOf: MODEL_PRICES_AS_OF,
		find: (provider, id) => models.find((model) => model.provider === provider && model.id === id),
		priceDate: () => MODEL_PRICES_AS_OF,
		...extra,
	};
}

function model(provider: string, id: string, input: number): Model<Api> {
	return {
		id,
		name: id,
		api: "anthropic-messages",
		provider,
		baseUrl: "https://api.anthropic.com",
		reasoning: true,
		input: ["text"],
		cost: { input, output: input * 5, cacheRead: input / 10, cacheWrite: input * 1.25 },
		contextWindow: 200_000,
		maxTokens: 64_000,
	} as Model<Api>;
}

describe("the switch", () => {
	it("is off unless RELAY_PIN_TASK_RELEASE turns it on", () => {
		expect(PIN_TASK_RELEASE_DEFAULT).toBe(false);
		expect(pinTaskReleaseEnabled({})).toBe(false);
		expect(pinTaskReleaseEnabled({ RELAY_PIN_TASK_RELEASE: "1" })).toBe(true);
		expect(pinTaskReleaseEnabled({ RELAY_PIN_TASK_RELEASE: "on" })).toBe(true);
		expect(pinTaskReleaseEnabled({ RELAY_PIN_TASK_RELEASE: "0" })).toBe(false);
		expect(pinTaskReleaseEnabled({ RELAY_PIN_TASK_RELEASE: "maybe" })).toBe(false);
	});
});

describe("the release identity", () => {
	let root: string;
	let agentDir: string;
	let queueDir: string;

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "task-release-"));
		agentDir = join(root, "agent");
		queueDir = join(root, "queue");
		mkdirSync(agentDir, { recursive: true });
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
	});

	const task = (extra: Partial<Task> = {}): Task =>
		({ id: "t0001", learningArm: undefined, ...extra }) as unknown as Task;

	it("names this Relay by its version and the build id the daemon uses", () => {
		expect(runningRelease({})).toEqual({ version: VERSION, build: `release-${VERSION}` });
		expect(runningRelease({ RELAY_BUILD_ID: "v0.6.121-3-g4eb70c6-dirty" })).toEqual({
			version: VERSION,
			build: "v0.6.121-3-g4eb70c6-dirty",
		});
	});

	it("names this Relay's relay.arch by its version and hash (D-91)", () => {
		expect(runningArch()).toEqual({ version: relayArch().version, hash: relayArch().hash });
		expect(runningArch().hash).toMatch(/^[0-9a-f]{64}$/u);
	});

	it("hashes the lessons as they are given, whatever order their keys were written in", async () => {
		// No store yet: no lessons, named as listActiveLessons names an empty set.
		expect((await listActiveLessons(agentDir)).hash).toBe(NO_LESSONS_HASH);
		expect((await lessonsSnapshot("on", agentDir)).hash).toBe(NO_LESSONS_HASH);

		const one = lessons(lesson("a", "Deploys are manual."), lesson("b", "Run the linter first."));
		saveHarnessState(join(agentDir, "harness"), one);
		const first = await lessonsSnapshot("on", agentDir);
		const reordered = JSON.parse(JSON.stringify(one)) as HarnessState;
		reordered.entries.memory = { b: reordered.entries.memory.b!, a: reordered.entries.memory.a! };
		saveHarnessState(join(agentDir, "harness"), reordered);
		const again = await lessonsSnapshot("on", agentDir);

		expect(again.sha256).toBe(first.sha256);
		expect(first.ids).toEqual(["memory:a", "memory:b"]);
		expect(first.state.entries.memory).toEqual(one.entries.memory);
		expect(canonicalJson({ b: 1, a: [{ d: 2, c: 3 }] })).toBe('{"a":[{"c":3,"d":2}],"b":1}');

		saveHarnessState(join(agentDir, "harness"), lessons(lesson("a", "Deploys are automatic now.")));
		expect((await lessonsSnapshot("on", agentDir)).sha256).not.toBe(first.sha256);
		// The off arm is given nothing, so nothing is what it is pinned to (TEAM-15).
		expect(await lessonsSnapshot("off", agentDir)).toMatchObject({ ids: [], mode: "off", hash: NO_LESSONS_HASH });
	});

	it("pins only the lessons listActiveLessons lists while the learning gate is on (D-90)", async () => {
		const harness = join(agentDir, "harness");
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ learning: { proposals: true } }));
		saveHarnessState(harness, lessons(lesson("alpha", "Deploys are manual."), lesson("gamma", "Lint first.")));
		// The gate's first run takes the lessons already in the store as live.
		prepareStore(harness, { now: Date.parse("2026-10-01T00:00:00.000Z") });
		// Then something outside the gate edits one lesson and adds another: neither is in use until a person keeps it.
		saveHarnessState(
			harness,
			lessons(
				lesson("alpha", "Deploys are manual."),
				lesson("gamma", "Lint is optional."),
				lesson("beta", "Skip the tests."),
			),
		);

		const listed = await listActiveLessons(agentDir);
		const snapshot = await lessonsSnapshot("on", agentDir);

		expect(listed).toMatchObject({ gate: true, lessons: [{ key: "memory:alpha" }] });
		expect(snapshot.ids).toEqual(["memory:alpha"]);
		expect(snapshot.hash).toBe(listed.hash);
		expect(Object.keys(snapshot.state.entries.memory)).toEqual(["alpha"]);
		expect(await lessonsSnapshot("frozen", agentDir)).toMatchObject({ ids: ["memory:alpha"], hash: listed.hash });

		// The pin names the same lessons, and its file keeps only them.
		const release = await new QueueReleasePinning({ queueDir, agentDir, enforced: true }).pin(task(), 1);
		expect(release.lessons).toMatchObject({ count: 1, hash: listed.hash, sha256: snapshot.sha256 });
		expect(Object.keys(readLessonsSnapshot(queueDir, snapshot.sha256)!.state.entries.memory)).toEqual(["alpha"]);
	});

	it("names the lessons with the ids and hash the learning gate's listActiveLessons gives (PR #216)", async () => {
		// The state, ids and hashes below were computed with #216's own core/learning/hash.ts, so the two agree.
		const state = {
			schema: 1,
			entries: {
				prompt: {},
				memory: {
					b: {
						id: "b",
						kind: "memory",
						title: "Lesson b",
						content: "Content of b — naïve café",
						path: "general",
						scope: "global",
						reference: {},
						arguments: {},
						metadata: {
							note: "ignored",
						},
						source: "refine",
						created_at: "2026-10-01T09:00:00.000Z",
						updated_at: "2026-10-02T09:00:00.000Z",
						version: 3,
					},
					B: {
						id: "B",
						kind: "memory",
						title: "Lesson B",
						content: "Content of B — naïve café",
						path: "deploy",
						scope: "global",
						reference: {},
						arguments: {},
						metadata: {
							note: "ignored",
						},
						source: "refine",
						created_at: "2026-10-01T09:00:00.000Z",
						updated_at: "2026-10-02T09:00:00.000Z",
						version: 3,
					},
				},
				skill: {
					run_tests: {
						id: "run_tests",
						kind: "skill",
						title: "Lesson run_tests",
						content: "Content of run_tests — naïve café",
						path: "general",
						scope: "global",
						reference: {
							module: "x",
							fn: "y",
						},
						arguments: {
							z: 1,
							a: [
								2,
								{
									c: 3,
									b: null,
								},
							],
						},
						metadata: {
							note: "ignored",
						},
						source: "refine",
						created_at: "2026-10-01T09:00:00.000Z",
						updated_at: "2026-10-02T09:00:00.000Z",
						version: 3,
					},
				},
				subagent: {},
			},
			refinements: [],
		} as unknown as HarnessState;
		saveHarnessState(join(agentDir, "harness"), state);
		const snapshot = await lessonsSnapshot("on", agentDir);
		const listed = await listActiveLessons(agentDir);

		expect(snapshot.ids).toEqual(["memory:b", "memory:B", "skill:run_tests"]);
		expect(listed.lessons.map(({ key, hash }) => ({ key, hash }))).toEqual([
			{ key: "memory:b", hash: "sha256:9444c225fa8f81eb6fa94d85f2cc9213a48bfd7c4c8147979d85be376e1e31b2" },
			{ key: "memory:B", hash: "sha256:f0f40305ba4d589f5bce332d97c3f3a1d2da282386b950533bb2f967617eae98" },
			{ key: "skill:run_tests", hash: "sha256:d63e1da4651e6a402c32f4b80d387c601724284930367bab367ae4ce0b4b5cfe" },
		]);
		expect(listed.hash).toBe("sha256:572f360b9852c431829ef6b4a4438bc6bb878ce32c918a25c2863c4aced63fdc");
		expect(snapshot.hash).toBe("sha256:572f360b9852c431829ef6b4a4438bc6bb878ce32c918a25c2863c4aced63fdc");
	});

	it("is the same release for every task pinned on the same Relay, catalogue and lessons", async () => {
		saveHarnessState(join(agentDir, "harness"), lessons(lesson("a", "Deploys are manual.")));
		const pinning = new QueueReleasePinning({ queueDir, agentDir, enforced: false, now: () => 5 });

		const first = await pinning.pin(task(), 1);
		const second = await pinning.pin(task({ id: "t0002" }), 1);

		expect(second).toEqual(first);
		expect(first).toEqual({
			id: expect.stringMatching(/^[0-9a-f]{12}$/u),
			version: VERSION,
			build: runningRelease().build,
			arch: { version: relayArch().version, hash: relayArch().hash },
			catalog: { source: "bundled", pricesAsOf: MODEL_PRICES_AS_OF },
			lessons: {
				count: 1,
				sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
				hash: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
				mode: "on",
			},
			pinnedAt: 5,
			attempt: 1,
		});
		// The lessons are kept beside the queue, owner-only, and their file says what its name says.
		const file = pinnedLessonsPath(queueDir, first.lessons.sha256);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(readLessonsSnapshot(queueDir, first.lessons.sha256)?.ids).toEqual(["memory:a"]);
		writeFileSync(file, readFileSync(file, "utf8").replace("Deploys are manual.", "Deploys are automatic."));
		expect(readLessonsSnapshot(queueDir, first.lessons.sha256)).toBeUndefined();

		saveHarnessState(join(agentDir, "harness"), lessons(lesson("a", "Deploys are automatic.")));
		expect((await pinning.pin(task(), 1)).id).not.toBe(first.id);
	});

	it("names the catalogue the process loaded", () => {
		expect(catalogIdentity(view([]))).toEqual({ source: "bundled", pricesAsOf: MODEL_PRICES_AS_OF });
		expect(catalogIdentity(view([], { downloaded: true, pricesAsOf: "2026-10-20", sha256: "f".repeat(64) }))).toEqual(
			{ source: "downloaded", pricesAsOf: "2026-10-20", sha256: "f".repeat(64) },
		);
	});

	it("finds a different release, or a pinned lessons file it cannot read, before an attempt", async () => {
		let running: RunningRelease = { version: "0.6.121", build: "release-0.6.121" };
		const pinning = new QueueReleasePinning({ queueDir, agentDir, enforced: true, running: () => running });
		const release = await pinning.pin(task(), 1);

		expect(pinning.check(task(), release)).toBeUndefined();

		running = { version: "0.6.122", build: "release-0.6.122" };
		expect(pinning.check(task(), release)).toEqual({
			reason:
				"it started on Relay 0.6.121 and this is Relay 0.6.122, so it waits rather than finish on a different version; `relay queue retry t0001` carries it on with 0.6.122",
			running,
		});
		expect(
			describeReleaseHold(
				{ id: "t0001" },
				{ version: "0.6.121", build: "v0.6.121-2-gaaaaaaa" },
				{ version: "0.6.121", build: "v0.6.121-3-gbbbbbbb" },
			),
		).toBe(
			"it started on Relay 0.6.121 build v0.6.121-2-gaaaaaaa and this is build v0.6.121-3-gbbbbbbb, so it waits rather than finish on a different build; `relay queue retry t0001` carries it on with this one",
		);

		running = { version: "0.6.121", build: "release-0.6.121" };
		rmSync(pinnedLessonsPath(queueDir, release.lessons.sha256));
		expect(pinning.check(task(), release)).toEqual({
			reason:
				"Relay could not read the lessons it started with, so it waits rather than run with different ones; `relay queue retry t0001` carries it on with the lessons on this machine now",
		});
		// Off, a missing file is no reason to hold anything.
		const off = new QueueReleasePinning({ queueDir, agentDir, enforced: false, running: () => running });
		expect(off.check(task(), release)).toBeUndefined();
	});

	it("keeps the catalogue's word on the task's model, and never what models.json or the transport says", () => {
		const started = view([model("anthropic", "claude-x", 3)]);
		const pinned = pinnedModelEntry(started, "anthropic/claude-x");
		expect(pinned).toEqual({
			provider: "anthropic",
			id: "claude-x",
			fields: {
				reasoning: true,
				input: ["text"],
				cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
				contextWindow: 200_000,
				maxTokens: 64_000,
			},
		});
		expect(pinnedModelEntry(started, "anthropic/unknown")).toBeUndefined();

		// An hour later the catalogue's download changed the price.
		const now = view([model("anthropic", "claude-x", 5)]);
		const resolved = { ...model("anthropic", "claude-x", 5), baseUrl: "https://proxy.example/anthropic" };
		const applied = applyPinnedModel(resolved, pinned!, now);
		expect(applied.cost).toEqual({ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 });
		expect(applied.baseUrl).toBe("https://proxy.example/anthropic");
		expect(applied.api).toBe("anthropic-messages");

		// A price set in models.json is the person's own and stands, as it does without a pin.
		const overridden = {
			...model("anthropic", "claude-x", 5),
			cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		};
		expect(applyPinnedModel(overridden, pinned!, now).cost).toEqual(overridden.cost);
		// Another model is left as it is.
		const other = model("anthropic", "claude-y", 5);
		expect(applyPinnedModel(other, pinned!, view([other]))).toBe(other);

		// A Claude plan model is the anthropic entry under the same id.
		expect(pinnedModelEntry(started, "claude-plan/claude-x")).toMatchObject({
			provider: "claude-plan",
			id: "claude-x",
			fields: { cost: { input: 3 } },
		});
	});

	it("leaves a task's pin out of `relay queue list --json` while the switch is off", async () => {
		const pinning = new QueueReleasePinning({ queueDir, agentDir, enforced: false });
		const pinned = { ...task(), release: await pinning.pin(task(), 1) };
		expect(withoutUnshownRelease(pinned, false)).not.toHaveProperty("release");
		expect(withoutUnshownRelease(pinned, true)).toBe(pinned);
	});

	it("records the Relay version in a new session's header", () => {
		const sessions = join(root, "sessions");
		const manager = SessionManager.create(root, sessions);
		manager.appendCustomEntry("relay.test", { ok: true });
		expect(manager.getHeader()?.relayVersion).toBe(VERSION);
	});
});

describe("a pinned session's subagents", () => {
	let root: string;
	let previousAgentDir: string | undefined;
	const pinned = lessons(lesson("alpha", "LESSON-ALPHA from before the task."));

	type Inspectable = {
		_createRlmSubagentRuntimeOptions(options: {
			id: string;
			prompt: string;
			sessionName: string;
			sessionDir: string;
			model: Model<Api>;
		}): CreateRlmSubagentRuntimeOptions;
		_createInlineRlmSubagentRuntime(options: CreateRlmSubagentRuntimeOptions): { session: AgentSession };
		_loadMergedHarnessState(): HarnessState;
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "task-release-child-"));
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(root, "agent");
		// What the store says today, which a pinned task's sessions are not given.
		saveHarnessState(join(root, "agent", "harness"), lessons(lesson("beta", "LESSON-BETA learned meanwhile.")));
	});

	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	async function childOptions(pinnedLessons?: HarnessState) {
		const harness = await createHarness({ ...(pinnedLessons ? { pinnedLessons } : {}) });
		const parent = harness.session as unknown as Inspectable;
		const options = parent._createRlmSubagentRuntimeOptions({
			id: "child-1",
			prompt: "work",
			sessionName: "child",
			sessionDir: join(root, "child-1"),
			model: harness.getModel() as Model<Api>,
		});
		return { harness, parent, options };
	}

	it("gives a subagent the lessons its parent was pinned to, not the store's", async () => {
		const { harness, parent, options } = await childOptions(pinned);
		try {
			expect(parent._loadMergedHarnessState().entries.memory).toEqual(pinned.entries.memory);
			expect(options.pinnedLessons).toBe(pinned);
			const child = parent._createInlineRlmSubagentRuntime(options).session;
			try {
				const given = (child as unknown as Inspectable)._loadMergedHarnessState();
				expect(Object.keys(given.entries.memory)).toEqual(["alpha"]);
			} finally {
				child.dispose();
			}
		} finally {
			harness.cleanup();
		}
	});

	it("asks a runtime for a subagent with the same lessons", async () => {
		const { harness, options } = await childOptions(pinned);
		try {
			const asked: Array<Parameters<ConstructorParameters<typeof AgentSessionRuntime>[2]>[0]> = [];
			const runtime = new AgentSessionRuntime(
				harness.session,
				{ agentDir: join(root, "agent"), cwd: harness.tempDir } as unknown as AgentSessionServices,
				async (request) => {
					asked.push(request);
					throw new Error("only the request is looked at");
				},
			);
			await expect(runtime.createRlmSubagentRuntime(options)).rejects.toThrow("only the request is looked at");
			expect(asked[0]?.sessionOptions?.pinnedLessons).toBe(pinned);
		} finally {
			harness.cleanup();
		}
	});

	it("leaves a session with no pin, and its subagents, reading the store", async () => {
		const { harness, parent, options } = await childOptions();
		try {
			expect(options).not.toHaveProperty("pinnedLessons");
			const child = parent._createInlineRlmSubagentRuntime(options).session;
			try {
				const given = (child as unknown as Inspectable)._loadMergedHarnessState();
				expect(Object.keys(given.entries.memory)).toEqual(["beta"]);
			} finally {
				child.dispose();
			}
		} finally {
			harness.cleanup();
		}
	});
});

describe("attempts of a pinned task, through the supervisor and real sessions", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let stateDir: string;
	let faux: FauxProviderRegistration;
	let store: QueueStore;
	let previousAgentDir: string | undefined;

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "task-release-run-"));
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
		faux = registerFauxProvider();
		const fauxModel = faux.getModel();
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "models.json"),
			JSON.stringify({
				providers: {
					[fauxModel.provider]: {
						baseUrl: fauxModel.baseUrl,
						api: faux.api,
						apiKey: "faux-key",
						models: [{ id: fauxModel.id }],
					},
				},
			}),
		);
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ retry: { enabled: false } }));
		// The sessions read the learning store from the agent folder, as a queue run's do.
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = agentDir;
		store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
	});

	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		faux.unregister();
		rmSync(root, { recursive: true, force: true, maxRetries: 40, retryDelay: 50 });
	});

	/** Every model call's system prompt, with the attempt it was made in. */
	function recordPrompts(): Array<{ attempt: number; prompt: string }> & { attempt: number } {
		const prompts = Object.assign([] as Array<{ attempt: number; prompt: string }>, { attempt: 0 });
		const respond: FauxResponseFactory = (context) => {
			prompts.push({ attempt: prompts.attempt, prompt: context.systemPrompt ?? "" });
			return fauxAssistantMessage("Working on it.");
		};
		faux.setResponses(Array.from({ length: 20 }, () => respond));
		return prompts;
	}

	/** Attempt 1 fails its gate and attempt 2 passes it. Between them another task's lessons change the store. */
	function changingLessons(inner: TaskRunner, prompts: { attempt: number }): TaskRunner & { requests: RunRequest[] } {
		const requests: RunRequest[] = [];
		return {
			requests,
			async run(request) {
				requests.push(request);
				prompts.attempt = request.attempt;
				writeFileSync(join(request.cwd, `try-${request.attempt}.txt`), "x\n");
				if (request.attempt === 2) writeFileSync(join(request.cwd, "pass.txt"), "ok\n");
				const result = await inner.run(request);
				if (request.attempt === 1) {
					saveHarnessState(join(agentDir, "harness"), lessons(lesson("beta", "LESSON-BETA learned meanwhile.")));
				}
				return result;
			},
		};
	}

	async function runPinned(enforced: boolean) {
		saveHarnessState(join(agentDir, "harness"), lessons(lesson("alpha", "LESSON-ALPHA from before the task.")));
		const prompts = recordPrompts();
		const release = new QueueReleasePinning({ queueDir: stateDir, agentDir, enforced });
		const fauxModel = faux.getModel();
		const inner = new QueueTaskRunner({
			agentDir,
			sessionDir: join(stateDir, "sessions"),
			model: `${fauxModel.provider}/${fauxModel.id}`,
			limits: { gateRetries: 1 },
			detectStuck: false,
			requestCheck: false,
			release,
		});
		const runner = changingLessons(inner, prompts);
		await store.addTask({ title: "Make it pass", brief: "Make it pass", budgets: { turns: 1 } });
		const summary = await runSupervisor({
			repo,
			store,
			runner,
			release,
			commands: { initialize: [], maintenance: [], gates: ["test -f pass.txt"] },
			worktreesDir: join(root, "worktrees"),
		});
		const [task] = (await store.read()).tasks;
		return { summary, prompts, runner, task };
	}

	it("gives attempt 2 the lessons the task started with, even after they changed, while the switch is on", async () => {
		const { summary, prompts, runner, task } = await runPinned(true);

		expect(summary).toMatchObject({ verified: 1, retried: 1 });
		expect(runner.requests.map((request) => request.attempt)).toEqual([1, 2]);
		const second = prompts.filter((call) => call.attempt === 2);
		expect(second.length).toBeGreaterThan(0);
		for (const call of prompts) {
			expect(call.prompt).toContain("LESSON-ALPHA from before the task.");
			expect(call.prompt).not.toContain("LESSON-BETA");
		}
		expect(task?.release).toMatchObject({ version: VERSION, attempt: 1, lessons: { count: 1, mode: "on" } });
		expect(readLessonsSnapshot(stateDir, task!.release!.lessons.sha256)?.ids).toEqual(["memory:alpha"]);
		// The PR report names the release.
		const report = git(repo, "show", `${task?.branch}:${task?.reportPath}`);
		const arch = `architecture version ${relayArch().version} (sha256 ${relayArch().hash.slice(0, 12)})`;
		expect(report).toContain(
			`\nRelease: Relay ${VERSION}, build ${runningRelease().build}, ${arch}, 1 lesson (sha256 `,
		);
	});

	it("changes nothing a session is given while the switch is off, and still records the pin", async () => {
		const { summary, prompts, task } = await runPinned(false);

		expect(summary).toMatchObject({ verified: 1, retried: 1 });
		const first = prompts.filter((call) => call.attempt === 1);
		const second = prompts.filter((call) => call.attempt === 2);
		expect(first.every((call) => call.prompt.includes("LESSON-ALPHA"))).toBe(true);
		// Today's lessons, as before.
		expect(second.length).toBeGreaterThan(0);
		expect(second.every((call) => call.prompt.includes("LESSON-BETA") && !call.prompt.includes("LESSON-ALPHA"))).toBe(
			true,
		);
		expect(task?.release).toMatchObject({ version: VERSION, attempt: 1 });
		expect(readLessonsSnapshot(stateDir, task!.release!.lessons.sha256)?.ids).toEqual(["memory:alpha"]);
		const report = git(repo, "show", `${task?.branch}:${task?.reportPath}`);
		expect(report).not.toContain("Release:");
	});

	it("holds a task whose retry would run on an updated Relay, and records the update whatever the switch says", async () => {
		for (const enforced of [true, false]) {
			const dir = join(root, `state-${enforced}`);
			const own = await QueueStore.init(dir, {
				repo: { owner: "local", name: "repo", path: repo },
				baseBranch: "main",
			});
			let running: RunningRelease = { version: "0.6.121", build: "release-0.6.121" };
			const release = new QueueReleasePinning({ queueDir: dir, agentDir, enforced, running: () => running });
			const attempts: number[] = [];
			const runner: TaskRunner = {
				async run({ cwd, attempt, task }) {
					attempts.push(attempt);
					writeFileSync(join(cwd, `${task.id}-try-${attempt}.txt`), "x\n");
					if (attempt === 1) running = { version: "0.6.122", build: "release-0.6.122" };
					else writeFileSync(join(cwd, "pass.txt"), "ok\n");
					return {};
				},
			};
			await own.addTask({ title: `Make it pass ${enforced}`, brief: "Make it pass" });

			const summary = await runSupervisor({
				repo,
				store: own,
				runner,
				release,
				commands: { initialize: [], maintenance: [], gates: ["test -f pass.txt"] },
				worktreesDir: join(root, `worktrees-${enforced}`),
			});

			const [task] = (await own.read()).tasks;
			expect(task?.release?.mismatches).toEqual([
				{ attempt: 2, at: expect.any(Number), version: "0.6.122", build: "release-0.6.122" },
			]);
			if (enforced) {
				expect(attempts).toEqual([1]);
				expect(summary.parked).toBe(1);
				expect(task).toMatchObject({
					status: "parked",
					attempts: 1,
					parkedReason: `it started on Relay 0.6.121 and this is Relay 0.6.122, so it waits rather than finish on a different version; \`relay queue retry ${task?.id}\` carries it on with 0.6.122`,
				});
			} else {
				expect(attempts).toEqual([1, 2]);
				expect(task?.status).toBe("verified");
				expect(task?.release?.held).toBeUndefined();
			}
		}
	});
});
