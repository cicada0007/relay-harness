/**
 * Six bugs a real end-to-end run of the meta-harness found (29 Oct 2026), each held here on the real path: a real
 * supervisor working a queue with `RELAY_META=1`, the meta queue runner with the real parts (`wire.ts`), a scripted
 * Relay worker, the fake `claude` and `codex` on a PATH of the test's own, the faux model provider answering the
 * verifier as the end-to-end run's stub model server did, and a check machine that answers by the files of the commit
 * it gets. Nothing reaches a model, E2B or GitHub.
 *
 * 1. A task with no spend limit wrote `"budgetUsd": null`, which no reader took, so `relay router learn` learned from 0.
 * 2. With one arm, a reproducing test it failed was taken to be wrong, so a wrong fix was picked.
 * 3. The record and the report said `model: "default"` for the model that ran.
 * 4. The report counted 0 turns for a task whose arm took 8.
 * 5. Exploring swapped an easy task's only arm for a harness that had proven nothing here.
 * 6. A stuck (failed) arm was picked and recorded as proven; "No attempt is good enough" said a sentence twice; and a
 *    lockfile an install made landed in the change of a repository that has none.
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
import { RELAY_ARCH } from "../src/core/arch/relay-arch.generated.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import { modelFromRelaySession } from "../src/core/meta/arms/steps.js";
import { setMetaPart } from "../src/core/meta/parts.js";
import { asksForDependencies, queueRunnerFor } from "../src/core/meta/queue-runner.js";
import { exploresTask } from "../src/core/meta/router/explore.js";
import { learnRepository } from "../src/core/meta/router/learn.js";
import { createRoute, planRoute } from "../src/core/meta/router/route.js";
import { outcomeJson, parseOutcomeLines, readOutcomes } from "../src/core/meta/router/store.js";
import { routerRules } from "../src/core/meta/router/table.js";
import { metaEnabled } from "../src/core/meta/switch.js";
import type { ArmOutcome, TaskProfile } from "../src/core/meta/types.js";
import { PICK_SYSTEM_PROMPT } from "../src/core/meta/verify/pick.js";
import { REPRODUCE_JUDGE_SYSTEM_PROMPT, REPRODUCE_SYSTEM_PROMPT } from "../src/core/meta/verify/reproduce.js";
import { REQUIREMENT_CHECK_SYSTEM_PROMPT, REQUIREMENTS_SYSTEM_PROMPT } from "../src/core/meta/verify/requirements.js";
import { CROSS_REVIEW_SYSTEM_PROMPT } from "../src/core/meta/verify/review.js";
import { createRealParts } from "../src/core/meta/wire.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { REQUEST_CHECK_SYSTEM_PROMPT } from "../src/core/queue/request-check.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { installFakeHarnesses } from "./fixtures/fake-harnesses.js";
import { archBeforeDecision10 } from "./fixtures/router-table-before-decision-10.js";

const PROVIDER = "faux-e2e";
const CALL_USD = 0.01;

// The end-to-end run's scratch repository: add() subtracts.
const BUGGY = "export function add(a, b) {\n\treturn a - b;\n}\n";
const FIXED = "export function add(a, b) {\n\treturn a + b;\n}\n";
/** t0004's wrong fix: the project's own tests still pass, and the model's requirement check says met. */
const WRONG = "export function add(a, b) {\n\treturn a * b;\n}\n";

/** The end-to-end run's request, which the rules read as a bug fix without asking a model. */
const REQUEST = "Fix add() in src/add.js: it subtracts, so add(2, 3) returns -1";

/** The stub model server's reproducing test, word for word. */
const REPRO_TEST = {
	path: "test/repro.test.js",
	content:
		'import { test } from "node:test";\nimport assert from "node:assert/strict";\nimport { add } from "../src/add.js";\ntest("add sums", () => assert.equal(add(2, 3), 5));\n',
	command: "node --test test/repro.test.js",
};

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A repository with no lockfile, as the end-to-end run's was. */
function initRepo(repo: string): string {
	mkdirSync(join(repo, "src"), { recursive: true });
	mkdirSync(join(repo, "test"));
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	git(repo, "config", "user.name", "Test");
	git(repo, "config", "user.email", "test@example.com");
	git(repo, "config", "commit.gpgsign", "false");
	writeFileSync(join(repo, "src", "add.js"), BUGGY);
	writeFileSync(join(repo, "test", "smoke.test.js"), "// the project's own tests, which pass\n");
	writeFileSync(join(repo, "package.json"), '{"type": "module", "scripts": {"test": "node --test"}}\n');
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", "base");
	return repo;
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

/**
 * What the stub model server answered, by system prompt: one reproducing test, judged to show the bug; two
 * requirements; a requirement check that reads `return a + b` as met, or, with `alwaysMet`, says met to anything (the
 * end-to-end run's wrong fix got "met"); every review "merge"; the picker "A".
 */
function answer(system: string, user: string, alwaysMet: boolean): unknown {
	switch (system) {
		case REPRODUCE_SYSTEM_PROMPT:
			return REPRO_TEST;
		case REPRODUCE_JUDGE_SYSTEM_PROMPT:
			return { verdict: "shows the bug", why: "add(2, 3) returned -1, not 5, which is the bug" };
		case REQUIREMENTS_SYSTEM_PROMPT:
			return { requirements: ["`add(a, b)` returns the sum a + b", "`add` keeps its name and signature"] };
		case REQUIREMENT_CHECK_SYSTEM_PROMPT: {
			const count = Math.max(1, (user.match(/^\d+\. /gmu) ?? []).length);
			const met = alwaysMet || /^\+.*return a \+ b/mu.test(user);
			return {
				verdicts: Array.from({ length: count }, (_, index) => ({
					n: index + 1,
					verdict: met || index > 0 ? "met" : "not met",
					evidence: met ? "src/add.js returns a + b" : "src/add.js still returns a - b",
				})),
			};
		}
		// D-115: the request check, asked once of every attempt: no stated detail unmet, unless a test says so.
		case REQUEST_CHECK_SYSTEM_PROMPT:
			return { details: [] };
		case CROSS_REVIEW_SYSTEM_PROMPT: {
			const letters = [...user.matchAll(/^Attempt ([A-H]):/gmu)].map((match) => match[1]);
			return {
				reviews: (letters.length > 0 ? letters : ["A"]).map((attempt) => ({
					attempt,
					verdict: "merge",
					problems: [],
					compared: "",
				})),
			};
		}
		case PICK_SYSTEM_PROMPT:
			return { pick: "A", confidence: 0.8, reason: "it ran the tests and saw them pass" };
		default:
			return "{}";
	}
}

/** A check machine that answers each command by what the commit's files hold, as `node --test` would. */
class FakeMachine implements CheckRunner {
	readonly requests: CheckRequest[] = [];

	constructor(private readonly repo: string) {}

	private read(head: string, path: string): string | undefined {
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
		const source = this.read(head, "src/add.js") ?? "";
		const done = (exitCode: number, output: string): GateRun => ({
			command,
			exitCode,
			timedOut: false,
			durationMs: 5,
			output,
		});
		const sums = source.includes("return a + b");
		// The project's own suite has no test of add(), so it passes whatever add() does; with the reproducing test in
		// the change, it runs that one too.
		if (command === "npm test") {
			return this.read(head, REPRO_TEST.path) !== undefined && !sums
				? done(1, "not ok 1 - add sums")
				: done(0, "# pass 1");
		}
		if (command === REPRO_TEST.command && this.read(head, REPRO_TEST.path) !== undefined) {
			return sums ? done(0, "ok 1 - add sums") : done(1, "not ok 1 - add sums\n  -1 !== 5");
		}
		return done(127, `sh: ${command}: not found`);
	}
}

class CapturingPublisher implements TaskPublisher {
	readonly published: Array<{ task: Task; context: PublishContext }> = [];
	async publish(task: Task, context: PublishContext): Promise<PullRequestRef> {
		this.published.push({ task, context });
		return { number: 7, url: "https://github.com/local/repo/pull/7" };
	}
}

/** What the scripted Relay worker does in its copy, and what its run says. */
interface Work {
	content: string;
	/** Extra files it leaves, such as a lockfile its own install made. */
	files?: Record<string, string>;
	/** Its session's replies came from this model (`provider/id`), as a real session file says. */
	model?: { provider: string; id: string };
	turns?: number;
	/** The run gave up on a stuck session, as the end-to-end run's t0001 did. */
	stuck?: boolean;
}

describe("the meta-harness on the real path, against the end-to-end run's six bugs (29 Oct 2026)", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let queueDir: string;
	let home: string;
	let store: QueueStore;
	let events: RunEventLog;
	let faux: FauxProviderRegistration;
	let registry: ModelRegistry;
	let alwaysMet: boolean;
	const commands: QueueCommands = { initialize: [], maintenance: [], gates: ["npm test"] };

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "meta-e2e-")));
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
		alwaysMet = false;
		faux.setResponses(
			Array.from(
				{ length: 400 },
				(): FauxResponseFactory => (context) => {
					const reply = answer(context.systemPrompt ?? "", userText(context), alwaysMet);
					const message: AssistantMessage = fauxAssistantMessage(
						typeof reply === "string" ? reply : JSON.stringify(reply),
					);
					return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: CALL_USD } } };
				},
			),
		);
	});

	afterEach(() => {
		setMetaPart("route", undefined);
		faux.unregister();
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	function environment(): NodeJS.ProcessEnv {
		const env: NodeJS.ProcessEnv = {
			...process.env,
			PATH: `${join(root, "bin")}:${process.env.PATH ?? ""}`,
			HOME: home,
			RELAY_META: "1",
			FAKE_CLAUDE_MODE: "file",
			FAKE_CLAUDE_FILE: "src/add.js",
			FAKE_CLAUDE_TEXT: FIXED,
		};
		for (const name of ["E2B_API_KEY", "RELAY_META_UNDERSTAND", "RELAY_META_ROUTER", "RELAY_META_VERIFY"]) {
			delete env[name];
		}
		return env;
	}

	/** A Relay worker, scripted by what each of its runs does, the last one again for any after. */
	function relayWorker(works: Work[]): TaskRunner & { requests: RunRequest[] } {
		const requests: RunRequest[] = [];
		return {
			requests,
			async run(request: RunRequest): Promise<RunResult> {
				requests.push(request);
				const work = works[Math.min(requests.length - 1, works.length - 1)] as Work;
				writeFileSync(join(request.cwd, "src", "add.js"), work.content);
				for (const [path, content] of Object.entries(work.files ?? {})) {
					writeFileSync(join(request.cwd, path), content);
				}
				let sessionFile: string | undefined;
				if (work.model) {
					sessionFile = join(root, `session-${requests.length}.jsonl`);
					const reply = {
						type: "message",
						message: {
							role: "assistant",
							content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test" } }],
							api: "openai-completions",
							provider: work.model.provider,
							model: work.model.id,
							usage: {},
							stopReason: "toolUse",
							timestamp: 0,
						},
					};
					writeFileSync(
						sessionFile,
						`${JSON.stringify({ type: "session", id: "s" })}\n${JSON.stringify(reply)}\n`,
					);
				}
				return {
					...(sessionFile ? { sessionFile } : {}),
					...(work.turns !== undefined ? { turns: work.turns } : {}),
					...(work.stuck
						? {
								stuck: {
									signal: "no-tool-calls",
									detail: "3 turns in a row without a tool call",
									reason: "",
									handoffs: 1,
								} as unknown as NonNullable<RunResult["stuck"]>,
							}
						: {}),
				};
			},
		};
	}

	async function addTask(budgets: { turns: number; usd?: number }, brief = REQUEST): Promise<void> {
		await store.addTask({
			title: "add() subtracts",
			brief,
			budgets,
			profile: {
				size: "S",
				risk: "low",
				kind: "code",
				crossFile: false,
				singleLanguage: true,
				testsExist: true,
			},
		});
	}

	async function run(worker: TaskRunner, queueCommands: QueueCommands = commands) {
		const env = environment();
		const machine = new FakeMachine(repo);
		const publisher = new CapturingPublisher();
		const lines: string[] = [];
		const model = registry.find(PROVIDER, "strong");
		if (!model) throw new Error("no faux model");
		// The end-to-end run's bugs were found with the starting table before decision 10 (30 Oct 2026): one Relay arm
		// on an easy task, the scripted worker here, with the fake `claude` usable beside it. relay.arch's own table now
		// starts Codex or Claude Code instead, so the real router routes here with that table pinned
		// (`fixtures/router-table-before-decision-10.ts`); every other part is the real one.
		setMetaPart("route", (context) => {
			const route = createRoute({ agentDir, env, arch: archBeforeDecision10(RELAY_ARCH) });
			return (task, profile) => route(task, profile, context.oneAtATime ? { oneAtATime: true } : {});
		});
		const worked = queueRunnerFor({
			enabled: metaEnabled(env),
			runner: relayWorker([{ content: FIXED }]),
			publisher,
			meta: () => ({
				repo,
				projectKey: "local/repo",
				queueDir,
				commands: queueCommands,
				relayRunner: () => worker,
				checkRunner: machine,
				worktreesDir: join(queueDir, "worktrees"),
				e2b: false,
				env,
				// E8: the fakes read what to do from FAKE_* variables, which the person's allow-list lets through.
				armEnv: ["FAKE_*"],
				switches: env,
				real: createRealParts({
					agentDir,
					env,
					services: async () => ({ settingsManager: SettingsManager.inMemory(), modelRegistry: registry }),
					verifierCall: () => ({ model, registry }),
					log: (line) => lines.push(line),
				}),
				log: (line) => lines.push(line),
			}),
		});
		const summary = await runSupervisor({
			repo,
			store,
			runner: worked.runner,
			commands: queueCommands,
			worktreesDir: join(queueDir, "worktrees"),
			events,
			checkRunner: machine,
			...(worked.publisher ? { publisher: worked.publisher } : {}),
		});
		const logged = readFileSync(events.file, "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as { type: string; [key: string]: unknown });
		const tasks = (await store.read()).tasks;
		return { summary, tasks, lines, logged, publisher };
	}

	function rawOutcomeLines(): Array<Record<string, unknown>> {
		return readFileSync(join(queueDir, "meta", "arm-outcomes.jsonl"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>);
	}

	it("1. learns from tasks with no spend limit: their lines are written without a limit and read back", async () => {
		await addTask({ turns: 5 });
		await addTask({ turns: 5 });
		const result = await run(relayWorker([{ content: FIXED }]));

		expect(result.summary.verified).toBe(2);
		// No line says null, which no reader took; the arm has no limit, said by leaving it out.
		const raw = rawOutcomeLines();
		expect(raw).toHaveLength(2);
		for (const line of raw) expect("budgetUsd" in (line.arm as object)).toBe(false);
		expect(parseOutcomeLines(readFileSync(join(queueDir, "meta", "arm-outcomes.jsonl"), "utf8")).problems).toEqual(
			[],
		);
		const read = readOutcomes(queueDir);
		expect(read.map((line) => [line.taskId, line.arm.budgetUsd, line.picked, line.proven])).toEqual([
			["t0001", Number.POSITIVE_INFINITY, true, true],
			["t0002", Number.POSITIVE_INFINITY, true, true],
		]);
		// `relay router learn`: the table stands on both tasks.
		const learned = await learnRepository({ agentDir, projectKey: "local/repo", now: Date.now(), queueDir });
		const cell = learned.table.cells.find((each) => each.kind === "bug" && each.difficulty === "easy");
		expect(cell?.sets.reduce((sum, set) => sum + set.local.runs, 0)).toBe(2);
		expect(cell?.sets.reduce((sum, set) => sum + set.local.proven, 0)).toBe(2);
	});

	it("1. reads the lines people's machines already have, with null for no limit, and round-trips a limit", () => {
		const line: ArmOutcome = {
			at: "2026-10-29T17:51:30.795Z",
			projectKey: "local/proj",
			taskId: "t0002",
			kind: "other",
			difficulty: "hard",
			arm: {
				harness: "relay",
				model: "default",
				strategy: "direct",
				budgetUsd: Number.POSITIVE_INFINITY,
				where: "local",
			},
			ending: "finished",
			verified: true,
			picked: true,
			costUsd: 0,
			durationMs: 3476,
			armId: "a1",
		};
		// The end-to-end run's own line, word for word but its version, as `JSON.stringify` wrote it before.
		const before = JSON.stringify(line);
		expect(before).toContain('"budgetUsd":null');
		const written = JSON.stringify(outcomeJson(line));
		expect(written).not.toContain("budgetUsd");
		const limited = { ...line, taskId: "t0003", arm: { ...line.arm, budgetUsd: 2.5 } };
		const parsed = parseOutcomeLines(
			[before, written, JSON.stringify(outcomeJson(limited)), before.replace("null", '"unlimited"')].join("\n"),
		);
		expect(parsed.problems).toEqual([]);
		expect(parsed.outcomes.map((outcome) => outcome.arm.budgetUsd)).toEqual([
			Number.POSITIVE_INFINITY,
			Number.POSITIVE_INFINITY,
			2.5,
			Number.POSITIVE_INFINITY,
		]);
		expect(parsed.outcomes[0]).toEqual(line);
		expect(parseOutcomeLines(before.replace("null", '"lots"')).problems).toEqual([
			"line 1: arm.budgetUsd is not an amount",
		]);
	});

	it("2. never picks a single arm's wrong fix that passes the project's checks but fails the confirmed reproducing test", async () => {
		alwaysMet = true;
		await addTask({ turns: 5 });
		const worker = relayWorker([{ content: WRONG, turns: 4 }]);
		const result = await run(worker);

		expect(result.summary.verified).toBe(0);
		const [task] = result.tasks;
		expect(task?.status).not.toBe("verified");
		const picks = result.logged.filter((event) => event.type === "meta.pick");
		expect(picks.length).toBeGreaterThan(0);
		for (const pick of picks) {
			expect(pick.picked).toBeNull();
			// The test stands as a gate: nothing says it is wrong itself.
			expect(String(pick.reason)).not.toContain("taken to be wrong itself");
			expect(String(pick.reason)).toMatch(
				/^No attempt is good enough to hand over\. a1 fails the test written from the request, even after it was given the failures and one more try\./u,
			);
			// 6: said once.
			expect(String(pick.reason)).not.toContain("so it was given the failures and one more try");
		}
		// The one repair try was given, told the test it failed.
		expect(
			worker.requests.some((request) => request.retry?.failure.includes("the test written from the request")),
		).toBe(true);
		const outcomes = readOutcomes(queueDir);
		expect(outcomes.length).toBeGreaterThan(0);
		expect(outcomes.every((line) => !line.picked && line.proven === false)).toBe(true);
		// 4: with nothing picked, the attempt's turns are its arm's, both rounds of it, not 0.
		expect(task?.history[0]?.turns).toBe(8);
		// The work is kept, never pushed, on a local branch.
		expect(git(repo, "branch", "--list", "relay/t0001/best-attempt")).toContain("relay/t0001/best-attempt");
	});

	it("3 and 4. records and shows the model that ran, and counts the picked arm's turns", async () => {
		await addTask({ turns: 20 });
		const result = await run(
			relayWorker([{ content: FIXED, model: { provider: "stub", id: "stub-coder" }, turns: 8 }]),
		);

		expect(result.summary.verified).toBe(1);
		const [task] = result.tasks;
		const [line] = readOutcomes(queueDir);
		expect(line?.arm.model).toBe("stub/stub-coder");
		const pick = result.logged.find((event) => event.type === "meta.pick");
		const rows = pick?.attempts as Array<{ model: string; words: { model: string } }>;
		expect(rows[0]?.model).toBe("stub/stub-coder");
		expect(rows[0]?.words.model).not.toBe("its own default");
		expect(String(pick?.reason)).toMatch(/^a1 \(Relay, [^)]+\) is picked:/u);
		// The attempt's turns are the picked arm's 8, in the record and on the report.
		expect(task?.history.at(-1)?.turns).toBe(8);
		const report = git(repo, "show", `${task?.branch}:${task?.reportPath}`);
		expect(report).toContain("8 turns");
		expect(report).not.toMatch(/\b0 turns\b/u);
	});

	it("5. explores an easy task by adding a second arm beside its only one, never in its place", async () => {
		// t0003 is one of the share of tasks that explores (by its id alone), as in the end-to-end run.
		const SHARE = routerRules(RELAY_ARCH).exploreShare ?? 0;
		expect(exploresTask("t0001", SHARE)).toBe(false);
		expect(exploresTask("t0002", SHARE)).toBe(false);
		expect(exploresTask("t0003", SHARE)).toBe(true);
		for (let index = 0; index < 3; index++) await addTask({ turns: 5 });
		const result = await run(relayWorker([{ content: FIXED }]));

		expect(result.summary.verified).toBe(3);
		const routes = result.logged.filter((event) => event.type === "meta.route");
		const armsOf = (index: number) =>
			(routes[index]?.arms as Array<{ harness: string; strategy: string }>).map(
				(arm) => `${arm.harness}:${arm.strategy}`,
			);
		expect(armsOf(0)).toEqual(["relay:direct"]);
		expect(armsOf(1)).toEqual(["relay:direct"]);
		// The explored task keeps its Relay arm, and plans one more beside it. Changed 17 Nov 2026 (D-116): on an easy
		// task the arms are worked one at a time, so the route names the arm that starts, and the explored one as later;
		// it would start only if the first failed Relay's own checks. Before, both started at once.
		const explored = [
			...armsOf(2),
			...(routes[2]?.later as Array<{ harness: string; strategy: string }>).map(
				(arm) => `${arm.harness}:${arm.strategy}`,
			),
		];
		expect(armsOf(2)).toEqual(["relay:direct"]);
		expect(explored).toHaveLength(2);
		expect(explored).toContain("relay:direct");
		expect(String(routes[2]?.reason)).toContain("To learn, this task also tries");
		expect(String(routes[2]?.reason)).not.toContain("takes the place of");
	});

	it("5. does not explore a one-arm task whose budget cannot give a second arm", () => {
		const rules = routerRules(RELAY_ARCH);
		const usable = { usable: true, why: "here" };
		const profile: TaskProfile = { kind: "bug", difficulty: "easy", runnable: { ok: true, checks: [] }, reason: "" };
		const plan = (budgetUsd: number) =>
			planRoute({
				task: {
					id: "t0003",
					repoDir: "/r",
					projectKey: "local/repo",
					request: REQUEST,
					baseCommit: "abc",
					budgetUsd,
				},
				profile,
				rules,
				minSamples: 5,
				usability: { relay: usable, "claude-code": usable, codex: usable },
			});
		// $1 keeps $0.20 for the checks; $0.80 cannot give two arms $0.50 each: one arm, Codex on relay.arch's table since
		// decision 10, no exploring.
		const small = plan(1);
		expect(small.arms.map((arm) => arm.harness)).toEqual(["codex"]);
		expect(small.reason).not.toContain("To learn");
		// $2 can: the Codex arm stays, and one more is added beside it.
		const roomy = plan(2);
		expect(roomy.arms).toHaveLength(2);
		expect(roomy.arms.some((arm) => arm.harness === "codex" && arm.strategy === "direct")).toBe(true);
		expect(roomy.arms.every((arm) => arm.budgetUsd === 0.8)).toBe(true);
		expect(roomy.reason).toContain("To learn, this task also tries");
	});

	it("6. never picks or records as proven an arm that ended failed on a stuck session, even with the right fix in its copy", async () => {
		await addTask({ turns: 5 });
		const result = await run(relayWorker([{ content: FIXED, stuck: true }]));

		expect(result.summary.verified).toBe(0);
		const picks = result.logged.filter((event) => event.type === "meta.pick");
		expect(picks.length).toBeGreaterThan(0);
		for (const pick of picks) {
			expect(pick.picked).toBeNull();
			expect(String(pick.reason)).toContain(
				"a1 failed (its session was stuck: 3 turns in a row without a tool call), so its change is not checked or handed over.",
			);
		}
		const outcomes = readOutcomes(queueDir);
		expect(outcomes.length).toBeGreaterThan(0);
		for (const line of outcomes) {
			expect(line.ending).toBe("failed");
			expect([line.picked, line.verified, line.proven]).toEqual([false, false, false]);
		}
	});

	it("6. leaves a lockfile an install made out of the change in a repository that has none", async () => {
		// The queue's own install in the task's worktree, and each arm's in its copy, make a package-lock.json.
		const install = `node -e "require('fs').writeFileSync('package-lock.json', JSON.stringify({ lockfileVersion: 3 }))"`;
		const withInstall: QueueCommands = { ...commands, initialize: [install] };
		await addTask({ turns: 5 });
		const result = await run(
			relayWorker([{ content: FIXED, files: { "yarn.lock": "# made by the arm's own install\n" } }]),
			withInstall,
		);

		expect(result.summary.verified).toBe(1);
		const [task] = result.tasks;
		const files = git(repo, "show", "--name-only", "--format=", `${task?.commit}`).split("\n");
		expect(files).toContain("src/add.js");
		expect(files).not.toContain("package-lock.json");
		expect(files).not.toContain("yarn.lock");
		expect(git(repo, "ls-tree", "-r", "--name-only", `${task?.branch}`)).not.toMatch(
			/package-lock\.json|yarn\.lock/u,
		);
		expect(
			result.lines.some((line) => line.includes("leaves `package-lock.json`, `yarn.lock` out of a1's change")),
		).toBe(true);
	});

	it("6. keeps a lockfile when the task asks for dependency changes", () => {
		expect(asksForDependencies(REQUEST)).toBe(false);
		expect(asksForDependencies("Upgrade the test dependencies and refresh the lockfile")).toBe(true);
		expect(asksForDependencies("add a package-lock.json")).toBe(true);
		expect(asksForDependencies("Tidy the build", { kind: "chore" })).toBe(true);
	});

	it("3. reads the model a Relay session ran on from its replies", () => {
		const reply = (provider: string, model: string) =>
			JSON.stringify({ type: "message", message: { role: "assistant", provider, model, content: [] } });
		const change = JSON.stringify({ type: "model_change", provider: "anthropic", modelId: "claude-x" });
		expect(modelFromRelaySession(`${change}\n`)).toBe("anthropic/claude-x");
		expect(modelFromRelaySession(`${change}\n${reply("stub", "stub-coder")}\n`)).toBe("stub/stub-coder");
		expect(modelFromRelaySession("")).toBeUndefined();
		expect(existsSync(root)).toBe(true);
	});
});
