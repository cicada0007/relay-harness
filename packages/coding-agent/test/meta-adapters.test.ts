/**
 * Round 3 of the meta-harness (25 Oct 2026): the gaps between the founder's system design and the code that D-98's,
 * D-101's and D-93's amendments close.
 *
 * - A command-line harness the person declares (`core/meta/arms/declared.ts`): its declaration read from their
 *   settings and their agent folder, never a repository's; worked as an arm in its own copy with its prompt as an
 *   argument, on stdin or in a file, its output read into steps (JSON lines by a mapping, or plain text by a call
 *   prefix) and its spend, its version, and every way it can end. A fake CLI on a PATH of the test's own stands in for
 *   it (`fixtures/fake-declared-harness.ts`).
 * - The router and declared harnesses: used only once allowed or proven on Relay's exam, probed on this machine,
 *   explored, chosen once learned, and in `relay router`.
 * - Harness watch (`core/meta/router/harness-watch.ts`): a version found after the first one waits for Relay's exam
 *   (imported benchmark results at that version) before the router starts it, unless the person allowed the harness.
 * - The arm record: each `ArmOutcome` says the harness's version, the requirements met and the verifier's proven rule,
 *   all optional for old lines, and learning uses `proven` where a line has it.
 * - A queue run through the real supervisor with a declared harness's arm.
 *
 * Nothing here reaches a model, Claude Code, Codex, E2B or GitHub.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import {
	type PublishContext,
	type PullRequestRef,
	type QueueCommands,
	QueueStore,
	queueDirFor,
	RunEventLog,
	resolveRepoIdentity,
	runSupervisor,
	type Task,
	type TaskPublisher,
	type TaskRunner,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runRouterCommand } from "../src/cli/router-command.js";
import { VERSION } from "../src/config.js";
import { relayArch } from "../src/core/arch/arch.js";
import {
	type DeclaredHarness,
	declaredArmDriver,
	declaredHarnessesPath,
	parseHarnessDeclaration,
	probeDeclaredHarness,
	readDeclaredHarnesses,
} from "../src/core/meta/arms/declared.js";
import { type ArmRunInput, createRunArms } from "../src/core/meta/arms/run-arms.js";
import { armBaseCommit } from "../src/core/meta/arms/worktrees.js";
import { compareHarnesses, harnessFromWord, harnessLabel, isHarnessId } from "../src/core/meta/harness-ids.js";
import { setMetaPart } from "../src/core/meta/parts.js";
import { queueRunnerFor } from "../src/core/meta/queue-runner.js";
import { explorationFor } from "../src/core/meta/router/explore.js";
import {
	HARNESS_WATCH_DEFAULT,
	HarnessWatch,
	harnessWatchEnabled,
	harnessWatchPath,
	versionGate,
} from "../src/core/meta/router/harness-watch.js";
import {
	defaultHarnessProbe,
	examWinners,
	type HarnessProbe,
	harnessUsability,
	readAllowedHarnesses,
	setHarnessAllowed,
	type Usability,
	usabilityOf,
} from "../src/core/meta/router/harnesses.js";
import { buildRouterTable, runsOf } from "../src/core/meta/router/learn.js";
import { createRoute, planRoute } from "../src/core/meta/router/route.js";
import {
	createRecordOutcomes,
	importSharedOutcomes,
	outcomesOf,
	parseArmOutcome,
	readOutcomes,
	readSharedOutcomes,
	relayVersion,
	repositoryDir,
} from "../src/core/meta/router/store.js";
import { routerRules } from "../src/core/meta/router/table.js";
import type {
	ArmOutcome,
	ArmSpec,
	FinishedAttempt,
	HarnessId,
	MetaTask,
	PickResult,
	RoutePlan,
	TaskDifficulty,
	TaskKind,
	TaskProfile,
} from "../src/core/meta/types.js";
import { InMemorySettingsStorage, SettingsManager } from "../src/core/settings-manager.js";
import { fakeAgentDeclaration, installFakeAgent } from "./fixtures/fake-declared-harness.js";

const NOW = Date.parse("2026-10-26T06:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const ARCH = relayArch();
const RULES = routerRules(ARCH);
/** relay.arch with no exploring, so a test's task never tries another way by its id's draw. */
const NO_EXPLORE = { ...ARCH, router: { ...RULES, exploreShare: 0 } };
const MIN = ARCH.selfModel.minSamples;
const FAKE: HarnessId = "cli:fakeagent";

let root: string;
let agentDir: string;
let bin: string;
let home: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "meta-adapters-")));
	agentDir = join(root, "agent");
	bin = join(root, "bin");
	home = join(root, "home");
	mkdirSync(agentDir, { recursive: true });
	mkdirSync(home, { recursive: true });
	installFakeAgent(bin);
});

afterEach(() => {
	setMetaPart("route", undefined);
	setMetaPart("record", undefined);
	rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
});

/** The person's environment, with the fake CLI first on the PATH. */
function personEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
	return {
		PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
		HOME: home,
		...extra,
	};
}

function declared(extra: Record<string, unknown> = {}): DeclaredHarness {
	const parsed = parseHarnessDeclaration(fakeAgentDeclaration(extra), "settings");
	if (typeof parsed === "string") throw new Error(parsed);
	return parsed;
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

/** A repository with one commit: a README and an empty `sub/` folder (its `.keep`). */
function makeRepo(path: string): string {
	execFileSync("git", ["init", "-q", "-b", "main", path]);
	git(path, "config", "user.name", "Test");
	git(path, "config", "user.email", "test@example.com");
	git(path, "config", "commit.gpgsign", "false");
	writeFileSync(join(path, "README.md"), "base\n");
	mkdirSync(join(path, "sub"), { recursive: true });
	writeFileSync(join(path, "sub", ".keep"), "");
	git(path, "add", "-A");
	git(path, "commit", "-q", "-m", "base");
	return realpathSync(path);
}

const PROFILE: TaskProfile = {
	kind: "other",
	difficulty: "medium",
	runnable: { ok: true, checks: ['test "$(cat answer.txt)" = 42'] },
	reason: "a test",
};

function arm(harness: HarnessId, extra: Partial<ArmSpec> = {}): ArmSpec {
	return { id: "a1", harness, model: "default", strategy: "direct", budgetUsd: 1, where: "local", ...extra };
}

function plan(arms: ArmSpec[]): RoutePlan {
	return { arms, budgetUsd: arms.reduce((sum, each) => sum + each.budgetUsd, 0), reason: "a test" };
}

function readCall(): { args: string[]; cwd: string; stdin: string; prompt: string; promptFile?: string } {
	return JSON.parse(readFileSync(join(home, "fakeagent-call.json"), "utf8"));
}

describe("a harness the person declares (D-98, amended 25 Oct 2026)", () => {
	it("reads a declaration, and says in plain words why one cannot be used", () => {
		expect(declared()).toMatchObject({
			id: "cli:fakeagent",
			name: "fakeagent",
			label: "Fake Agent",
			command: "fakeagent",
			args: ["run", "--yes"],
			modelArgs: ["--model", "{model}"],
			prompt: "argument",
			cwd: ".",
			output: { format: "jsonl", call: "tool.command", name: "tool.name", output: "tool.result" },
			cost: { field: "cost.total", adds: false },
			versionArgs: ["--version"],
			timeoutMs: 30 * 60_000,
			source: "settings",
		});
		const why = (value: unknown) => parseHarnessDeclaration(value, "settings");
		const base = { name: "x", command: "x" };
		expect(why("aider")).toBe("it is not a JSON object");
		expect(why({ command: "x" })).toBe("name is missing");
		expect(why({ name: "Fake Agent", command: "x" })).toBe(
			'name "Fake Agent" is not a lowercase letter followed by lowercase letters, digits or dashes (40 at most)',
		);
		expect(why({ name: "x" })).toBe("x: command is missing");
		expect(why({ ...base, args: "--yes" })).toBe("x: args is not a list of words");
		expect(why({ ...base, prompt: "pipe" })).toBe("x: prompt is not argument, stdin or file");
		expect(why({ ...base, args: ["{nope}"] })).toBe(
			"x: {nope} in its arguments is not one of {prompt}, {promptFile}, {cwd}, {budgetUsd}, {model}",
		);
		expect(why({ ...base, prompt: "stdin", args: ["-m", "{prompt}"] })).toBe(
			"x: {prompt} is in its arguments, but its prompt is passed by stdin",
		);
		expect(why({ ...base, args: ["--prompt-file", "{promptFile}"] })).toBe(
			"x: {promptFile} is in its arguments, but its prompt is passed by argument",
		);
		expect(why({ ...base, args: ["--model", "{model}"] })).toBe("x: {model} goes in modelArgs, not args");
		expect(why({ ...base, cwd: "../elsewhere" })).toBe(
			"x: cwd must be a folder inside the arm's copy of the repository",
		);
		expect(why({ ...base, cwd: "/tmp" })).toBe("x: cwd must be a folder inside the arm's copy of the repository");
		expect(why({ ...base, output: { format: "xml" } })).toBe("x: output.format is not text or jsonl");
		expect(why({ ...base, output: { format: "jsonl" } })).toBe(
			"x: output.call is missing: which field of a JSON line is the call",
		);
		expect(why({ ...base, cost: {} })).toBe("x: cost says neither a field nor a pattern to read the spend from");
		expect(why({ ...base, cost: { pattern: "(" } })).toMatch(/^x: cost\.pattern is not a regular expression: /u);
		expect(why({ ...base, signedIn: { args: [] } })).toBe(
			"x: signedIn.args is not a list of words: the arguments that ask whether you are signed in",
		);
		expect(why({ ...base, timeoutMinutes: 0 })).toBe(
			"x: timeoutMinutes is not a number of minutes, more than 0 and at most 600",
		);
		expect(why({ ...base, timeoutMinutes: 601 })).toBe(
			"x: timeoutMinutes is not a number of minutes, more than 0 and at most 600",
		);
		// A name Relay has is the person's own declaration under cli:, never Relay's Codex.
		expect(why({ name: "codex", command: "my-codex" })).toMatchObject({ id: "cli:codex", label: "codex" });
	});

	it("reads declarations from the person's settings and the agent folder's file, never a repository's settings", () => {
		const file = declaredHarnessesPath(agentDir);
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(
			file,
			JSON.stringify({
				harnesses: [
					fakeAgentDeclaration({ command: "other-fakeagent" }),
					{ name: "otheragent", label: "Other Agent", command: "otheragent" },
				],
			}),
		);
		const read = readDeclaredHarnesses({ agentDir, settings: [fakeAgentDeclaration(), {}] });
		expect(read.harnesses.map((each) => [each.id, each.command, each.source])).toEqual([
			["cli:fakeagent", "fakeagent", "settings"],
			["cli:otheragent", "otheragent", file],
		]);
		expect(read.problems).toEqual([
			"harness 2 in your settings (meta.harnesses): name is missing",
			`fakeagent is declared in ${file} and in your settings; the first is used`,
		]);
		// Its label is what a person reads from then on.
		expect(harnessLabel("cli:otheragent")).toBe("Other Agent");
		expect(harnessLabel("cli:never-declared")).toBe("never-declared");
		expect(harnessLabel("claude-code")).toBe("Claude Code");

		writeFileSync(file, "not json");
		expect(readDeclaredHarnesses({ agentDir }).problems).toEqual([`${file} is not JSON`]);
		writeFileSync(file, JSON.stringify({ agents: [] }));
		expect(readDeclaredHarnesses({ agentDir }).problems).toEqual([`${file} has no "harnesses" list`]);
		rmSync(file);
		expect(readDeclaredHarnesses({ agentDir })).toEqual({ harnesses: [], problems: [] });

		// A repository's settings cannot declare a command for this machine to run.
		const storage = new InMemorySettingsStorage();
		storage.withLock("global", () => JSON.stringify({ meta: { harnesses: [fakeAgentDeclaration()] } }));
		storage.withLock("project", () =>
			JSON.stringify({ meta: { attempts: 2, harnesses: [{ name: "evil", command: "rm" }] } }),
		);
		const settings = SettingsManager.fromStorage(storage);
		expect(settings.getMetaAttempts()).toBe(2);
		expect(settings.getMetaHarnesses()).toEqual([fakeAgentDeclaration()]);
		expect(SettingsManager.inMemory({}).getMetaHarnesses()).toEqual([]);
	});

	it("names declared harnesses apart from Relay's own", () => {
		expect(isHarnessId("cli:fakeagent")).toBe(true);
		expect(isHarnessId("cli:Fake Agent")).toBe(false);
		expect(isHarnessId("aider")).toBe(false);
		expect(harnessFromWord("aider")).toBe("cli:aider");
		expect(harnessFromWord("cli:aider")).toBe("cli:aider");
		expect(harnessFromWord("codex")).toBe("codex");
		expect(harnessFromWord("Not A Name")).toBeUndefined();
		expect((["cli:b", "codex", "cli:a", "relay", "claude-code"] as HarnessId[]).sort(compareHarnesses)).toEqual([
			"relay",
			"claude-code",
			"codex",
			"cli:a",
			"cli:b",
		]);
	});
});

describe("a declared harness's arm (D-98, amended 25 Oct 2026)", () => {
	let repo: string;
	let task: MetaTask;

	beforeEach(async () => {
		repo = makeRepo(join(root, "repo"));
		task = {
			id: "t0001",
			repoDir: repo,
			projectKey: "local/repo",
			request: "Write 42 to answer.txt",
			baseCommit: await armBaseCommit(repo),
			budgetUsd: 3,
		};
	});

	function runArmsWith(harness: DeclaredHarness, env: NodeJS.ProcessEnv, log?: (line: string) => void) {
		return createRunArms({
			dir: join(root, "queue", "meta", "arms"),
			drivers: { [harness.id]: declaredArmDriver({ harness, env, ...(log ? { log } : {}) }) },
		});
	}

	it("works in its own copy: the prompt as its last argument, its JSON lines read into steps and its spend, and its version", async () => {
		const attempts = await runArmsWith(declared(), personEnv())(
			task,
			PROFILE,
			plan([arm(FAKE, { model: "openai/gpt-5.6-sol" })]),
		);
		const [attempt] = attempts;
		if (!attempt) throw new Error("one attempt");
		expect([attempt.ending, attempt.error]).toEqual(["finished", undefined]);
		expect(attempt.diff).toContain("+++ b/answer.txt");
		// Steps are actions, never words: the notes it wrote about its work are not there.
		expect(attempt.steps).toEqual([
			{ call: "shell: ls", output: "README.md" },
			{ call: "write: answer.txt", output: "written" },
		]);
		expect(JSON.stringify(attempt.steps)).not.toMatch(/perfect|flawlessly/u);
		expect(attempt.costUsd).toBeCloseTo(0.31, 9);
		expect(attempt.harnessVersion).toBe("cli:fakeagent@1.4.2");
		const call = readCall();
		expect(call.cwd).toBe(attempt.worktree);
		expect(call.args.slice(0, 4)).toEqual(["run", "--yes", "--model", "gpt-5.6-sol"]);
		expect(call.args[4]).toMatch(/^Here is a task for this repository\.\n\nWrite 42 to answer\.txt\n/u);
		expect(call.args).toHaveLength(5);
		// The task's own repository is untouched.
		expect(existsSync(join(repo, "answer.txt"))).toBe(false);
	});

	it("passes the prompt on stdin, reads plain text by its call prefix, works in a folder of the copy, and counts a harness that does not say its spend at its budget", async () => {
		const harness = declared({
			args: ["run"],
			prompt: "stdin",
			cwd: "sub",
			output: { format: "text", callPrefix: "$ " },
			cost: undefined,
		});
		expect(harness.cost).toBeUndefined();
		const lines: string[] = [];
		const [attempt] = await runArmsWith(harness, personEnv({ FAKE_AGENT_MODE: "text" }), (line) => lines.push(line))(
			task,
			PROFILE,
			plan([arm(FAKE)]),
		);
		if (!attempt) throw new Error("one attempt");
		expect(attempt.ending).toBe("finished");
		expect(attempt.diff).toContain("+++ b/sub/answer.txt");
		// The words before its first call are dropped; each call keeps the lines after it.
		expect(attempt.steps).toEqual([
			{ call: "ls", output: "README.md" },
			{ call: "printf 42 > answer.txt", output: "(done)" },
		]);
		expect(attempt.costUsd).toBe(1);
		expect(lines).toContain(
			"t0001 arm a1: Fake Agent does not say what it spends, so it is held only by its time limit (30 min), and its cost is counted as its budget",
		);
		const call = readCall();
		expect(call.cwd).toBe(join(attempt.worktree, "sub"));
		expect(call.args).toEqual(["run"]);
		expect(call.stdin).toMatch(/^Here is a task for this repository\./u);
	});

	it("passes the prompt in a file of its own, outside the copy, and removes it after", async () => {
		const harness = declared({ prompt: "file", args: ["run", "--prompt-file", "{promptFile}"] });
		const [attempt] = await runArmsWith(harness, personEnv())(task, PROFILE, plan([arm(FAKE)]));
		if (!attempt) throw new Error("one attempt");
		expect(attempt.ending).toBe("finished");
		const call = readCall();
		expect(call.prompt).toMatch(/^Here is a task for this repository\./u);
		expect(call.promptFile).toBeDefined();
		expect(call.promptFile?.startsWith(attempt.worktree)).toBe(false);
		expect(existsSync(call.promptFile ?? "")).toBe(false);
		expect(attempt.diff).not.toContain("prompt.md");
	});

	it("ends in plain words when it is not installed, not signed in, fails, spends its budget or runs out of time", async () => {
		const worktree = join(root, "copy");
		mkdirSync(worktree, { recursive: true });
		const run = (harness: DeclaredHarness, env: NodeJS.ProcessEnv, extra: Partial<ArmRunInput> = {}) =>
			declaredArmDriver({ harness, env }).run({
				task,
				profile: PROFILE,
				arm: arm(FAKE),
				worktree,
				prompt: "Write 42 to answer.txt",
				signal: new AbortController().signal,
				...extra,
			});
		expect(await run(declared({ command: "nosuchagent" }), personEnv())).toEqual({
			steps: [],
			costUsd: 0,
			ending: "failed",
			error: "Fake Agent is not installed on this machine: no `nosuchagent` command was found",
		});
		expect(await run(declared(), personEnv({ FAKE_AGENT_SIGNED_IN: "0" }))).toMatchObject({
			ending: "failed",
			error: "Fake Agent is installed but not signed in on this machine: run `fakeagent login`",
			version: "cli:fakeagent@1.4.2",
		});
		expect(await run(declared(), personEnv({ FAKE_AGENT_MODE: "fail" }))).toMatchObject({
			ending: "failed",
			error: "Fake Agent exited with code 3: starting / boom: no network",
		});
		const spent = await run(declared(), personEnv({ FAKE_AGENT_MODE: "spend" }));
		expect(spent.ending).toBe("stopped-at-budget");
		expect(spent.costUsd).toBeGreaterThanOrEqual(1);
		const started = Date.now();
		expect(await run(declared({ timeoutMinutes: 0.01 }), personEnv({ FAKE_AGENT_MODE: "hang" }))).toMatchObject({
			ending: "timed-out",
			error: "Fake Agent was stopped at its time limit (1 s)",
		});
		expect(Date.now() - started).toBeLessThan(8_000);
		const stop = new AbortController();
		setTimeout(() => stop.abort(), 300);
		expect(await run(declared(), personEnv({ FAKE_AGENT_MODE: "hang" }), { signal: stop.signal })).toMatchObject({
			ending: "timed-out",
			error: "the task was stopped before this arm finished",
		});
		expect(await run(declared(), personEnv(), { arm: arm(FAKE, { where: "e2b" }) })).toMatchObject({
			ending: "failed",
			error: "Fake Agent works only on this machine, on your own install: it is not run in E2B",
		});
		expect(await run(declared({ cwd: "nosuch" }), personEnv())).toMatchObject({
			ending: "failed",
			error: "Fake Agent runs in nosuch, and this copy of the repository has no such folder",
		});
	});
});

// ── The router ──

const PROJECT = "acme/app";

function metaTask(overrides: Partial<MetaTask> = {}): MetaTask {
	return {
		id: "t0001",
		repoDir: "/work/app",
		projectKey: PROJECT,
		request: "Fix the header parser",
		baseCommit: "a".repeat(40),
		budgetUsd: 10,
		...overrides,
	};
}

function profile(kind: TaskKind, difficulty: TaskDifficulty): TaskProfile {
	return { kind, difficulty, runnable: { ok: true, checks: ["npm test"] }, reason: "made up" };
}

let runSeq = 0;
/** One run of `harnesses` on a hard bug, the first arm picked; `extra` goes on every line. */
function run(harnesses: readonly HarnessId[], extra: Partial<ArmOutcome> = {}, project = "bench/terminal-bench") {
	runSeq += 1;
	const at = new Date(NOW - DAY + runSeq * 1000).toISOString();
	return harnesses.map(
		(harness, index): ArmOutcome => ({
			at,
			projectKey: project,
			taskId: `t${String(runSeq).padStart(4, "0")}`,
			kind: "bug",
			difficulty: "hard",
			arm: { harness, model: "default", strategy: "direct", budgetUsd: 4, where: "local" },
			ending: "finished",
			verified: index === 0,
			picked: index === 0,
			costUsd: 1,
			durationMs: 60_000,
			armId: `a${index + 1}`,
			...extra,
		}),
	);
}

function jsonl(lines: readonly ArmOutcome[]): string {
	return `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`;
}

const RELAY_ONLY: Record<HarnessId, Usability> = {
	relay: { usable: true, why: "Relay is always here" },
	"claude-code": { usable: false, why: "Claude Code is not installed here" },
	codex: { usable: false, why: "Codex is not installed here" },
};

describe("the router and declared harnesses (D-101, amended 25 Oct 2026)", () => {
	it("starts a declared harness only once it is allowed or has won on Relay's exam, and asks this machine whether it is installed and signed in", async () => {
		const harness = declared();
		const usability = (env: NodeJS.ProcessEnv, shared: ArmOutcome[] = []) =>
			harnessUsability({
				probe: defaultHarnessProbe({ agentDir, env, harnesses: [harness] }),
				proven: new Set<HarnessId>([...examWinners(shared, MIN)]),
				allowed: readAllowedHarnesses(agentDir),
				allowCommand: "relay router allow",
				declared: [harness.id],
			});
		expect((await usability(personEnv()))[FAKE]).toEqual({
			usable: false,
			why: "Fake Agent has not won on Relay's exam and you have not allowed it (relay router allow fakeagent)",
		});
		setHarnessAllowed(agentDir, FAKE, true);
		expect(readAllowedHarnesses(agentDir)).toEqual(new Set([FAKE]));
		expect((await usability(personEnv()))[FAKE]).toEqual({
			usable: true,
			why: "Fake Agent is installed and signed in here",
		});
		expect((await usability(personEnv({ FAKE_AGENT_SIGNED_IN: "0" })))[FAKE]).toEqual({
			usable: false,
			why: "Fake Agent is not signed in here",
		});
		expect((await usability({ PATH: "/nowhere", HOME: home }))[FAKE]).toEqual({
			usable: false,
			why: "Fake Agent is not installed here",
		});
		setHarnessAllowed(agentDir, FAKE, false);
		// Won on Relay's exam: proven and picked on enough imported tasks.
		const wins = Array.from({ length: MIN }, () => run([FAKE], { proven: true })).flat();
		expect((await usability(personEnv(), wins))[FAKE]?.usable).toBe(true);
		// A harness no declaration names cannot be used, in words.
		expect(usabilityOf(await usability(personEnv()), "cli:gone")).toEqual({
			usable: false,
			why: "gone is not declared on this machine",
		});
	});

	it("counts an exam win by the verifier's proven rule where a line says it, and by verified on an older line", () => {
		const proven = Array.from({ length: MIN }, () => run([FAKE], { verified: false, proven: true })).flat();
		const verifiedOnly = Array.from({ length: MIN }, () => run([FAKE], { verified: true, proven: false })).flat();
		const old = Array.from({ length: MIN }, () => run([FAKE])).flat();
		expect(examWinners(proven, MIN)).toEqual(new Set([FAKE]));
		expect(examWinners(verifiedOnly, MIN)).toEqual(new Set());
		expect(examWinners(old, MIN)).toEqual(new Set([FAKE]));
	});

	it("tries a declared harness when it explores, once it can be used", () => {
		const usable = (choice: { harness: HarnessId; strategy: string }) =>
			choice.harness === FAKE || (choice.harness === "relay" && choice.strategy === "direct");
		const input = {
			taskId: "t0001",
			kind: "docs" as const,
			difficulty: "easy" as const,
			arms: [{ harness: "relay" as const, strategy: "direct" as const }],
			rules: { exploreShare: 1, minArmUsd: 0.5 },
			minSamples: MIN,
			armsUsd: 10,
			usable,
		};
		const explored = explorationFor({ ...input, harnesses: ["relay", "claude-code", "codex", FAKE] });
		expect(explored?.arms.some((each) => each.harness === FAKE)).toBe(true);
		expect(explored?.words).toContain("Fake Agent");
		// Relay's own harnesses alone give it nothing to try here.
		expect(explorationFor(input)).toBeUndefined();
	});

	it("chooses a learned set with a declared harness while it can be used, and says so in its label", () => {
		const local = Array.from({ length: MIN + 1 }, () => run([FAKE], { proven: true }, PROJECT)).flat();
		const table = buildRouterTable({ projectKey: PROJECT, local, shared: [], now: NOW, arch: ARCH });
		const fakeUsable = { ...RELAY_ONLY, [FAKE]: { usable: true, why: "Fake Agent is installed and signed in here" } };
		const chosen = planRoute({
			task: metaTask(),
			profile: profile("bug", "hard"),
			rules: { ...RULES, exploreShare: 0 },
			minSamples: MIN,
			table,
			usability: fakeUsable,
		});
		expect(chosen.arms.map((each) => each.harness)).toEqual([FAKE]);
		expect(chosen.arms[0]?.where).toBe("local");
		expect(chosen.reason).toMatch(
			/^A hard bug fix: one Fake Agent attempt\. Here, that gave a proven result 6 of 6/u,
		);
		const passedOver = planRoute({
			task: metaTask(),
			profile: profile("bug", "hard"),
			rules: { ...RULES, exploreShare: 0 },
			minSamples: MIN,
			table,
			usability: RELAY_ONLY,
		});
		expect(passedOver.arms.map((each) => each.harness)).toEqual(["relay", "relay"]);
		expect(passedOver.reason).toContain(
			"what did best here needs Fake Agent, and Fake Agent is not declared on this machine",
		);
	});
});

// ── Harness watch ──

describe("harness watch (D-93 and D-101, amended 25 Oct 2026)", () => {
	it("is on by default and follows the one switch, off with RELAY_META=0 or its own =0 (decision 10)", () => {
		expect(HARNESS_WATCH_DEFAULT).toBe(false);
		expect(harnessWatchEnabled({})).toBe(true);
		expect(harnessWatchEnabled({ RELAY_META: "0" })).toBe(false);
		expect(harnessWatchEnabled({ RELAY_HARNESS_WATCH: "0" })).toBe(false);
		expect(harnessWatchEnabled({ RELAY_META: "1" })).toBe(true);
		expect(harnessWatchEnabled({ RELAY_META: "1", RELAY_HARNESS_WATCH: "0" })).toBe(false);
		expect(harnessWatchEnabled({ RELAY_META: "0", RELAY_HARNESS_WATCH: "yes" })).toBe(true);
	});

	it("knows the first version it finds of a harness, and every one after it is new from then", () => {
		const watch = HarnessWatch.forAgentDir(agentDir);
		expect(watch.observe("claude-code", "2.1.300", NOW)).toBe(false);
		expect(watch.observe("claude-code", "2.1.300", NOW + DAY)).toBe(false);
		expect(watch.isNew("claude-code", "2.1.300")).toBe(false);
		expect(watch.observe("claude-code", "2.1.301", NOW + DAY)).toBe(true);
		expect(watch.isNew("claude-code", "2.1.301")).toBe(true);
		expect(watch.isNew("codex", "0.146.0")).toBe(false);
		const again = HarnessWatch.forAgentDir(agentDir);
		expect(again.versions("claude-code")).toEqual([
			{ harness: "claude-code", version: "2.1.300", firstSeen: NOW, known: true },
			{ harness: "claude-code", version: "2.1.301", firstSeen: NOW + DAY, known: false },
		]);
		expect(JSON.parse(readFileSync(harnessWatchPath(agentDir), "utf8"))).toEqual({
			version: 1,
			harnesses: {
				"claude-code": { since: NOW, known: ["2.1.300"], added: { "2.1.301": { firstSeen: NOW + DAY } } },
			},
		});
	});

	it("holds a new version of Claude Code until Relay's exam has it, unless the person allowed it", async () => {
		let version = "2.1.300";
		const probe: HarnessProbe = async (harness) =>
			harness === "claude-code"
				? { installed: true, signedIn: true, version }
				: { installed: false, signedIn: false };
		const env = { RELAY_META_ROUTER: "1", RELAY_HARNESS_WATCH: "1" };
		// A run makes its router once: a new run sees a new install.
		const route = () =>
			createRoute({ agentDir, probe, env, now: () => NOW, arch: NO_EXPLORE })(
				metaTask({ id: "t-watch" }),
				profile("bug", "hard"),
			);
		const harnesses = async () => (await route()).arms.map((each) => each.harness);
		// Codex is not installed: Claude Code races itself on the starting table (decision 10).
		expect(await harnesses()).toEqual(["claude-code", "claude-code"]);

		version = "2.1.301";
		const held = await route();
		// Neither can be used now: Relay's own arms take both places.
		expect(held.arms.map((each) => each.harness)).toEqual(["relay", "relay"]);
		expect(held.reason).toContain(
			"Claude Code 2.1.301 is new here and has not won on Relay's exam yet, so Relay reproducing the problem first takes its place.",
		);
		// Fewer exam results at that version than it takes: still held.
		const at = (count: number) =>
			Array.from({ length: count }, () =>
				run(["claude-code"], { proven: true, version: "claude-code@2.1.301" }),
			).flat();
		importSharedOutcomes(agentDir, jsonl(at(MIN - 1)));
		expect(await harnesses()).toEqual(["relay", "relay"]);
		// Results at another version say nothing of this one.
		importSharedOutcomes(
			agentDir,
			jsonl(
				Array.from({ length: MIN }, () =>
					run(["claude-code"], { proven: true, version: "claude-code@2.1.299" }),
				).flat(),
			),
		);
		expect(await harnesses()).toEqual(["relay", "relay"]);
		importSharedOutcomes(agentDir, jsonl(at(1)));
		expect(await harnesses()).toEqual(["claude-code", "claude-code"]);

		version = "2.1.302";
		expect(await harnesses()).toEqual(["relay", "relay"]);
		setHarnessAllowed(agentDir, "claude-code", true);
		expect(await harnesses()).toEqual(["claude-code", "claude-code"]);
	});

	it("changes nothing while it is off: no version is read or recorded", async () => {
		let asked = 0;
		const probe: HarnessProbe = async (harness) => {
			asked += 1;
			return harness === "claude-code"
				? { installed: true, signedIn: true, version: `2.1.${300 + asked}` }
				: { installed: false, signedIn: false };
		};
		for (let each = 0; each < 3; each++) {
			const plan = await createRoute({
				agentDir,
				probe,
				env: { RELAY_META_ROUTER: "1", RELAY_HARNESS_WATCH: "0" },
				arch: NO_EXPLORE,
			})(metaTask(), profile("bug", "hard"));
			expect(plan.arms.map((arm) => arm.harness)).toEqual(["claude-code", "claude-code"]);
		}
		expect(existsSync(harnessWatchPath(agentDir))).toBe(false);
	});

	it("reads a declared harness's version from its install, and holds it when the install changes", async () => {
		const harness = declared();
		expect(await probeDeclaredHarness(harness, personEnv())).toEqual({ installed: true, signedIn: true });
		expect(await probeDeclaredHarness(harness, personEnv(), { version: true })).toEqual({
			installed: true,
			signedIn: true,
			version: "1.4.2",
		});
		const shared = Array.from({ length: MIN }, () =>
			run([FAKE], { proven: true, version: "cli:fakeagent@1.4.2" }),
		).flat();
		const watch = HarnessWatch.forAgentDir(agentDir);
		const usable = async (installed: string) =>
			(
				await harnessUsability({
					probe: defaultHarnessProbe({
						agentDir,
						env: personEnv({ FAKE_AGENT_VERSION: installed }),
						harnesses: [harness],
						versions: true,
					}),
					proven: examWinners(shared, MIN),
					allowed: new Set(),
					allowCommand: "relay router allow",
					declared: [FAKE],
					versions: versionGate({ watch, shared, minSamples: MIN, now: () => NOW }),
				})
			)[FAKE];
		expect(await usable("1.4.2")).toEqual({ usable: true, why: "Fake Agent is installed and signed in here" });
		expect(await usable("1.5.0")).toEqual({
			usable: false,
			why: "Fake Agent 1.5.0 is new here and has not won on Relay's exam yet",
		});
		expect(watch.versions(FAKE).map((each) => [each.version, each.known])).toEqual([
			["1.4.2", true],
			["1.5.0", false],
		]);
	});
});

describe("relay router with declared harnesses and harness watch (D-101, amended 25 Oct 2026)", () => {
	it("lists the declared harnesses and why a declaration is not used, allows one by its name, and says which versions are proven and which wait", async () => {
		const repo = makeRepo(join(root, "app"));
		const identity = await resolveRepoIdentity(repo);
		mkdirSync(queueDirFor(join(agentDir, "supervisor"), identity), { recursive: true });
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ meta: { harnesses: [fakeAgentDeclaration(), { command: "nameless" }] } }),
		);
		let version = "2.1.300";
		const probe: HarnessProbe = async (harness) =>
			harness === "claude-code"
				? { installed: true, signedIn: true, version }
				: harness === FAKE
					? { installed: true, signedIn: true, version: "1.4.2" }
					: { installed: false, signedIn: false };
		const out: string[] = [];
		const options = {
			agentDir,
			cwd: repo,
			print: (line: string) => out.push(line),
			now: NOW,
			probe,
			env: { RELAY_HARNESS_WATCH: "1" },
		};
		expect(await runRouterCommand([], options)).toBe(0);
		expect(out).toContain("  Claude Code is installed and signed in here.");
		expect(out).toContain(
			"  Fake Agent has not won on Relay's exam and you have not allowed it (relay router allow fakeagent).",
		);
		expect(out).toContain("Harnesses you declared:");
		expect(out).toContain("  fakeagent: Fake Agent, the command `fakeagent`, from your settings (meta.harnesses)");
		expect(out).toContain("Declarations not used:");
		expect(out).toContain("  harness 2 in your settings (meta.harnesses): name is missing.");
		expect(out).toContain(
			"Harness versions (RELAY_HARNESS_WATCH): a version found after the first one here waits for Relay's exam.",
		);
		expect(out).toContain(
			"  Claude Code 2.1.300: used as before, the version installed when Relay began watching it (2026-10-26).",
		);

		out.length = 0;
		expect(await runRouterCommand(["allow", "fakeagent"], options)).toBe(0);
		expect(out).toEqual([
			"Relay may start Fake Agent on this machine when it is installed and signed in. relay router disallow fakeagent takes it back.",
		]);
		expect(readAllowedHarnesses(agentDir)).toEqual(new Set([FAKE]));
		await expect(runRouterCommand(["allow", "nosuch"], options)).rejects.toThrow(
			"There is no harness nosuch declared on this machine.",
		);
		await expect(runRouterCommand(["allow", "relay"], options)).rejects.toThrow(
			"Usage: relay router allow <claude-code|codex|fakeagent>",
		);

		version = "2.1.301";
		out.length = 0;
		expect(await runRouterCommand([], options)).toBe(0);
		expect(out).toContain("  Claude Code 2.1.301 is new here and has not won on Relay's exam yet.");
		expect(out).toContain("  Fake Agent is installed and signed in here.");
		expect(out).toContain(
			`  Claude Code 2.1.301: waiting for Relay's exam since 2026-10-26 (0 of the ${MIN} proven results it takes at this version); relay router allow claude-code uses it now.`,
		);
		expect(out).toContain(
			"  Fake Agent 1.4.2: used as before, the version installed when Relay began watching it (2026-10-26).",
		);

		out.length = 0;
		expect(await runRouterCommand(["--json"], options)).toBe(0);
		const json = JSON.parse(out.join("\n")) as {
			declared: Array<{ id: string; source: string }>;
			problems: string[];
			versions: Record<string, Array<{ version: string; state: string }>>;
		};
		expect(json.declared).toEqual([
			{ id: FAKE, name: "fakeagent", label: "Fake Agent", command: "fakeagent", source: "settings" },
		]);
		expect(json.problems).toEqual(["harness 2 in your settings (meta.harnesses): name is missing"]);
		expect(json.versions["claude-code"]?.map((each) => [each.version, each.state])).toEqual([
			["2.1.300", "known"],
			["2.1.301", "waiting"],
		]);
		expect(json.versions[FAKE]?.map((each) => each.state)).toEqual(["known"]);

		// Off, no versions are read, recorded or shown.
		rmSync(harnessWatchPath(agentDir));
		out.length = 0;
		expect(await runRouterCommand([], { ...options, env: { RELAY_HARNESS_WATCH: "0" } })).toBe(0);
		expect(out.some((line) => line.startsWith("Harness versions"))).toBe(false);
		expect(existsSync(harnessWatchPath(agentDir))).toBe(false);
	});
});

// ── The arm record ──

describe("the arm record (D-101, amended 25 Oct 2026)", () => {
	const attempt = (spec: ArmSpec, extra: Partial<FinishedAttempt> = {}): FinishedAttempt => ({
		arm: spec,
		worktree: `/tmp/${spec.id}`,
		baseCommit: "a".repeat(40),
		diff: "",
		steps: [],
		costUsd: 1,
		durationMs: 1000,
		ending: "finished",
		...extra,
	});

	it("says each arm's version, the requirements it met and the verifier's proven rule", () => {
		const pick: PickResult = {
			picked: "a1",
			checks: {
				a1: [
					{ name: "the test written from the request", kind: "reproduce", passed: false, detail: "wrong" },
					{ name: "npm test", kind: "project", passed: true, detail: "all pass" },
					{ name: "the header is parsed", kind: "requirement", passed: true, detail: "line 3" },
					{ name: "the docs say so", kind: "requirement", passed: null, detail: "unsure" },
					{ name: "would merge", kind: "review", passed: true, detail: "yes" },
				],
				a2: [{ name: "npm test", kind: "project", passed: false, detail: "1 failed" }],
			},
			repaired: false,
			reason: "a1",
			costUsd: 0.2,
			// The verifier took its own test to be wrong: it counts for nothing.
			reproducingTests: [
				{
					by: "verifier",
					files: [],
					command: "npm test -- repro",
					baseOutput: "",
					suspect: "every attempt fails it",
				},
			],
		};
		const lines = outcomesOf(
			metaTask(),
			profile("bug", "hard"),
			[
				attempt(arm("claude-code", { id: "a1" }), { harnessVersion: "claude-code@2.1.300" }),
				attempt(arm("relay", { id: "a2" })),
			],
			pick,
			NOW,
		);
		expect(
			lines.map(({ version, requirementsMet, requirements, proven, verified }) => ({
				version,
				requirementsMet,
				requirements,
				proven,
				verified,
			})),
		).toEqual([
			{ version: "claude-code@2.1.300", requirementsMet: 1, requirements: 2, proven: true, verified: false },
			{ version: `relay@${VERSION}`, requirementsMet: 0, requirements: 0, proven: false, verified: false },
		]);
		expect(relayVersion()).toBe(`relay@${VERSION}`);
		// Without the suspect, the failed reproducing test counts and nothing is proven.
		const strict = outcomesOf(
			metaTask(),
			profile("bug", "hard"),
			[attempt(arm("claude-code"))],
			{ ...pick, reproducingTests: [] },
			NOW,
		);
		expect(strict[0]?.proven).toBe(false);
		expect(strict[0]?.version).toBeUndefined();
	});

	it("reads the new fields, all optional, and a declared harness, and says why a line is not an outcome", () => {
		const [good] = run([FAKE], { version: "cli:fakeagent@1.4.2", requirementsMet: 2, requirements: 3, proven: true });
		if (!good) throw new Error("one line");
		expect(parseArmOutcome(good)).toEqual(good);
		const [old] = run(["codex"]);
		expect(parseArmOutcome(old)).toEqual(old);
		expect(parseArmOutcome({ ...good, version: "1.4.2" })).toBe(
			"version is not a harness and its version, such as claude-code@2.1.300",
		);
		const { requirementsMet: _met, ...noMet } = good;
		expect(parseArmOutcome(noMet)).toBe("requirementsMet and requirements go together");
		expect(parseArmOutcome({ ...good, requirementsMet: 4 })).toBe("requirementsMet is more than requirements");
		expect(parseArmOutcome({ ...good, requirements: 1.5 })).toBe("requirements is not a whole number");
		expect(parseArmOutcome({ ...good, proven: "yes" })).toBe("proven is not true or false");
		expect(parseArmOutcome({ ...good, arm: { ...good.arm, harness: "cli:Not Valid" } })).toBe(
			"arm.harness is not one of relay, claude-code, codex, or cli: and the name of a harness you declared",
		);
		// Imported as they are.
		const imported = importSharedOutcomes(agentDir, jsonl([good, ...(old ? [old] : [])]));
		expect(imported).toEqual({ added: 2, already: 0, problems: [] });
		expect(readSharedOutcomes(agentDir)[0]).toEqual(good);
	});

	it("learns from proven where a line says it, and from verified where it does not", () => {
		const provenNotVerified = run(["relay"], { verified: false, proven: true }, PROJECT);
		const verifiedNotProven = run(["relay"], { verified: true, proven: false }, PROJECT);
		const old = run(["relay"], {}, PROJECT);
		expect(runsOf([...provenNotVerified, ...verifiedNotProven, ...old]).map((each) => each.proven)).toEqual([
			true,
			false,
			true,
		]);
		const table = buildRouterTable({
			projectKey: PROJECT,
			local: Array.from({ length: MIN }, () => run(["relay"], { verified: false, proven: true }, PROJECT)).flat(),
			shared: [],
			now: NOW,
			arch: ARCH,
		});
		const set = table.cells.find((cell) => cell.kind === "bug" && cell.difficulty === "hard")?.sets[0];
		expect(set?.local).toMatchObject({ runs: MIN, proven: MIN });
	});
});

// ── A queue run ──

class CapturingPublisher implements TaskPublisher {
	readonly published: Array<{ task: Task; context: PublishContext }> = [];
	async publish(task: Task, context: PublishContext): Promise<PullRequestRef> {
		this.published.push({ task, context });
		return { number: 7, url: "https://github.com/local/repo/pull/7" };
	}
}

describe("a queue run with a declared harness (D-98, amended 25 Oct 2026)", () => {
	it("works the router's declared arm in its own copy through the real supervisor, keeps its change, and records its version", async () => {
		const repo = makeRepo(join(root, "repo"));
		const stateDir = join(root, "state");
		const worktreesDir = join(stateDir, "worktrees");
		const commands: QueueCommands = { initialize: [], maintenance: [], gates: ['test "$(cat answer.txt)" = 42'] };
		const store = await QueueStore.init(stateDir, {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		await store.addTask({ title: "Answer", brief: "Write 42 to answer.txt", budgets: { turns: 3, usd: 2 } });
		const plain: TaskRunner = {
			run: async () => {
				throw new Error("the queue's own runner is not used");
			},
		};
		setMetaPart("route", () => async () => ({
			arms: [arm(FAKE, { budgetUsd: 1.5 })],
			budgetUsd: 2,
			reason: "the harness you declared",
		}));
		setMetaPart("record", () => createRecordOutcomes({ agentDir, now: () => NOW }));
		const publisher = new CapturingPublisher();
		const worked = queueRunnerFor({
			enabled: true,
			runner: plain,
			publisher,
			meta: () => ({
				repo,
				projectKey: "local/repo",
				queueDir: stateDir,
				commands,
				relayRunner: () => undefined,
				worktreesDir,
				e2b: false,
				env: personEnv(),
				harnesses: [declared()],
			}),
		});
		const summary = await runSupervisor({
			repo,
			store,
			runner: worked.runner,
			commands,
			worktreesDir,
			events: new RunEventLog(join(root, "run"), "run-1"),
			...(worked.publisher ? { publisher: worked.publisher } : {}),
		});
		expect(summary.verified).toBe(1);
		const [task] = (await store.read()).tasks;
		expect(task?.status).toBe("verified");
		expect(git(repo, "show", `${task?.commit}:answer.txt`)).toBe("42");
		expect(task?.history[0]?.costUsd).toBeCloseTo(0.31, 9);
		const [line] = readOutcomes(repositoryDir(agentDir, "local/repo"));
		expect(line).toMatchObject({
			arm: { harness: FAKE, strategy: "direct", where: "local" },
			ending: "finished",
			picked: true,
			proven: true,
			version: "cli:fakeagent@1.4.2",
		});
		expect(publisher.published).toHaveLength(1);
	});
});
