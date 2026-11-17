/**
 * The meta-harness verifier (D-99): reproduce first, the project's checks on a clean copy, requirement checks, a blind
 * cross-review, one repair try, and the pick, with its proof on the pull request. Against the faux provider (every
 * model answer is scripted by the system prompt it is asked with), attempts in real git worktrees in a temp folder, and
 * a check machine that reads the commit it is given and answers by what its files hold. One test runs the checks for
 * real in clean checkouts with node.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
import { type CheckRequest, type CheckResult, type CheckRunner, type GateRun, LOCAL_CHECKS } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { RELAY_ARCH } from "../src/core/arch/relay-arch.generated.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import type { ArmSpec, FinishedAttempt, MetaTask, PickResult, TaskProfile, Verify } from "../src/core/meta/types.js";
import { ask, type VerifyContext } from "../src/core/meta/verify/context.js";
import {
	ACTIONS_NOTE,
	checkEstimateUsd,
	createVerify,
	META_VERIFY_ENV,
	metaVerifyEnabled,
	OWN_COMMAND_NOTE,
	PICK_SYSTEM_PROMPT,
	proofForPullRequest,
	type RepairAttempt,
	renderProof,
	repairSendBackText,
	showOrder,
	VerifyBudget,
	type VerifyOptions,
	verifierMachine,
	verifierModel,
	verifyPart,
	verifyRules,
	worstCallUsd,
} from "../src/core/meta/verify/index.js";
import {
	REPRODUCE_JUDGE_SYSTEM_PROMPT,
	REPRODUCE_SYSTEM_PROMPT,
	TEST_COMMAND_SYSTEM_PROMPT,
} from "../src/core/meta/verify/reproduce.js";
import { REQUIREMENT_CHECK_SYSTEM_PROMPT, REQUIREMENTS_SYSTEM_PROMPT } from "../src/core/meta/verify/requirements.js";
import { CROSS_REVIEW_SYSTEM_PROMPT } from "../src/core/meta/verify/review.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { describeTaskDiff, REQUEST_CHECK_SYSTEM_PROMPT } from "../src/core/queue/request-check.js";

const PROVIDER = "faux-verify";
const CALL_USD = 0.01;

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function priced(text: string, costUsd: number): AssistantMessage {
	const message = fauxAssistantMessage(text);
	return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: costUsd } } };
}

const BUGGY = "export function expired(at, now) {\n\treturn now > at + 60;\n}\n";
const FIXED = "export function expired(at, now) {\n\treturn now >= at + 60;\n}\n";
const BROKEN = "export function expired(at, now) {\n\treturn now >= at + 60; // BROKEN\n}\n";

const REQUEST =
	"Sessions expire one second late. `expired(at, now)` must be true once exactly 60 seconds have passed: `expired(0, 60)` is true.";

const REPRO_TEST = {
	path: "test/repro.test.js",
	content: 'import { expired } from "../src/expiry.js";\nif (!expired(0, 60)) throw new Error("expected true");\n',
	command: "node test/repro.test.js",
};

/** One model call as the faux provider saw it. */
interface SeenCall {
	system: string;
	user: string;
}

/** What the scripted model answers, by the system prompt it is asked with. */
interface Script {
	reproduce?: unknown;
	judge?: unknown;
	testCommand?: unknown;
	requirements?: unknown;
	/** The verdict for each requirement, from the attempt's diff. */
	met?: (diff: string) => boolean;
	/** Whether the reviewer would merge a diff. */
	merge?: (diff: string) => boolean;
	pick?: unknown;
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

/** The diffs of a review request, by the letter they are shown under. */
function reviewedDiffs(user: string): Map<string, string> {
	const diffs = new Map<string, string>();
	for (const match of user.matchAll(/^Attempt ([A-H]):\n<diff>\n([\s\S]*?)\n<\/diff>/gmu)) {
		diffs.set(match[1] ?? "", match[2] ?? "");
	}
	return diffs;
}

function answer(script: Script, system: string, user: string): unknown {
	switch (system) {
		case REPRODUCE_SYSTEM_PROMPT:
			return script.reproduce ?? REPRO_TEST;
		case REPRODUCE_JUDGE_SYSTEM_PROMPT:
			return script.judge ?? { verdict: "shows the bug", why: "it throws expected true, which is the bug" };
		case TEST_COMMAND_SYSTEM_PROMPT:
			return script.testCommand ?? { command: "node test/arm.test.js" };
		case REQUIREMENTS_SYSTEM_PROMPT:
			return (
				script.requirements ?? {
					requirements: ["`expired(0, 60)` is true", "`expired(at, now)` keeps its signature"],
				}
			);
		case REQUIREMENT_CHECK_SYSTEM_PROMPT: {
			const count = (user.match(/^\d+\. /gmu) ?? []).length;
			const met = (script.met ?? ((diff) => diff.includes(">=")))(user);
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
			return {
				reviews: [...reviewedDiffs(user)].map(([letter, diff]) => ({
					attempt: letter,
					verdict: merge(diff) ? "merge" : "do not merge",
					problems: merge(diff) ? [] : ["The comparison is unchanged, so the bug stays."],
					compared: "",
				})),
			};
		}
		case PICK_SYSTEM_PROMPT:
			return script.pick ?? { pick: "A", confidence: 0.8, reason: "it ran the check and saw it pass" };
		default:
			return "no idea";
	}
}

/** A check machine that reads the commit it is given and answers each command by what its files hold. */
class FakeMachine implements CheckRunner {
	readonly requests: CheckRequest[] = [];

	constructor(
		private readonly repo: string,
		private readonly usd = 0,
		/** Reports one run for all the commands, as a person's own runner does. */
		private readonly oneRun = false,
	) {}

	read(head: string, path: string): string | undefined {
		try {
			return execFileSync("git", ["show", `${head}:${path}`], { cwd: this.repo, encoding: "utf8" });
		} catch {
			return undefined;
		}
	}

	async check(request: CheckRequest): Promise<CheckResult> {
		this.requests.push(request);
		const place = `a clean checkout of commit ${request.head.slice(0, 12)}`;
		if (this.read(request.head, "src/expiry.js")?.includes("NOINSTALL")) {
			const install: GateRun = {
				command: "npm ci",
				exitCode: 1,
				timedOut: false,
				durationMs: 5,
				output: "lockfile out of date",
			};
			return {
				where: LOCAL_CHECKS,
				place,
				failedStage: "initialize",
				report: { passed: false, runs: [install] },
				files: [],
			};
		}
		const runs: GateRun[] = [];
		for (const command of request.commands.gates) {
			const run = this.run(request.head, command);
			runs.push(run);
			if (run.exitCode !== 0) break;
		}
		const passed = runs.every((run) => run.exitCode === 0);
		const shown = this.oneRun
			? [
					{
						command: "runner command",
						exitCode: passed ? 0 : 1,
						timedOut: false,
						durationMs: 9,
						output: runs.at(-1)?.output ?? "",
					},
				]
			: runs;
		return {
			where: LOCAL_CHECKS,
			place,
			report: { passed, runs: shown },
			files: [],
			...(this.usd > 0 ? { sandbox: { id: "sbx", template: "tpl", minutes: 1, usd: this.usd } } : {}),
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
		if (command === "npm test") {
			if (this.read(head, REPRO_TEST.path)?.includes("BREAKS_SUITE"))
				return done(1, "1 failing: no test suite found");
			return source.includes("BROKEN") ? done(1, "1 failing: syntax") : done(0, "3 passing");
		}
		if (command === "npm run lint") return done(0, "clean");
		const file = /^node (\S+)$/u.exec(command)?.[1];
		if (file && this.read(head, file)?.includes("ALWAYS_FAILS")) {
			return done(1, "AssertionError: the test expects what the request never asked");
		}
		if (file && this.read(head, file) !== undefined) {
			return source.includes(">=") ? done(0, "ok") : done(1, "Error: expected true\n    at test/repro.test.js:2");
		}
		return done(127, `sh: ${command}: not found`);
	}
}

const PROFILE: TaskProfile = {
	kind: "bug",
	difficulty: "easy",
	runnable: { ok: true, checks: ["npm test"] },
	reason: "a small bug with tests",
};

describe("the verifier's switch (D-99)", () => {
	it("is on by default with the meta-harness, off with RELAY_META=0 unless RELAY_META_VERIFY turns it on, with the adapter's yes and no words", () => {
		// Decision 10 (30 Oct 2026): the meta-harness is on unless RELAY_META=0, and the verifier with it.
		expect(metaVerifyEnabled({})).toBe(true);
		expect(metaVerifyEnabled({ RELAY_META: "0" })).toBe(false);
		for (const on of ["1", "true", "yes", "on", " ON "])
			expect(metaVerifyEnabled({ RELAY_META: "0", [META_VERIFY_ENV]: on })).toBe(true);
		for (const off of ["0", "false", "no", "off"]) {
			expect(metaVerifyEnabled({ [META_VERIFY_ENV]: off })).toBe(false);
		}
		// A word that is neither yes nor no leaves it to the one switch.
		expect(metaVerifyEnabled({ [META_VERIFY_ENV]: "maybe" })).toBe(true);
		expect(metaVerifyEnabled({ RELAY_META: "0", [META_VERIFY_ENV]: "maybe" })).toBe(false);
	});

	it("leaves the arm runner's stand-in in place while off, without reading the verifier's options", async () => {
		const standIn: Verify = async () => ({
			picked: "a1",
			checks: {},
			repaired: false,
			reason: "stand-in",
			costUsd: 0,
		});
		let read = 0;
		const options = (): VerifyOptions => {
			read++;
			throw new Error("not while off");
		};
		expect(verifyPart(standIn, options, { RELAY_META: "0" })).toBe(standIn);
		expect(verifyPart(standIn, options, { [META_VERIFY_ENV]: "0" })).toBe(standIn);
		expect(read).toBe(0);
		expect(() => verifyPart(standIn, options, { [META_VERIFY_ENV]: "1" })).toThrow("not while off");
		// On by default (decision 10): unset, the options are read.
		expect(() => verifyPart(standIn, options, {})).toThrow("not while off");
	});

	it("runs on the tier relay.arch names, strong", () => {
		expect(RELAY_ARCH.verify).toEqual({
			tier: "strong",
			maxRequirements: 8,
			// One repair, to match the design (redesign decision 7, 30 Oct 2026).
			repairMaxFailures: 1,
			diffChars: 60_000,
			sandboxCheckUsd: 0.05,
		});
		expect(verifyRules()).toBe(RELAY_ARCH.verify);
		const tiers = { decider: "p/decider", strong: "p/strong", fast: "p/fast" };
		expect(verifierModel(tiers)).toBe("p/strong");
		expect(verifierModel(tiers, { ...verifyRules(), tier: "decider" })).toBe("p/decider");
	});

	it("prices a model call at its most before it is made, and refuses what does not fit", () => {
		const model = { cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } } as Parameters<
			typeof worstCallUsd
		>[0];
		// 3,000 characters is at most 1,000 tokens; each round answers in full, and the second carries the first again.
		expect(worstCallUsd(model, 3_000, 1_000, 1)).toBeCloseTo((1_000 * 3 + 1_000 * 15) / 1e6, 9);
		expect(worstCallUsd(model, 3_000, 1_000, 2)).toBeCloseTo(
			(1_000 * 3 + 1_000 * 15 + 2_200 * 3 + 1_000 * 15) / 1e6,
			9,
		);
		const long = {
			cost: { ...model.cost, longContext: { above: 1_500, input: 6, output: 30, cacheRead: 0, cacheWrite: 0 } },
		};
		expect(worstCallUsd(long as typeof model, 3_000, 1_000, 2)).toBeCloseTo(
			(1_000 * 3 + 1_000 * 15 + 2_200 * 6 + 1_000 * 30) / 1e6,
			9,
		);
		// What a call under way could cost is held, so a second call made at the same time cannot spend it too.
		const shared = new VerifyBudget(0.5);
		const release = shared.hold(0.3);
		expect(shared.refusal(0.3)).toBe("it could cost up to $0.30, and the task's budget has $0.20 left");
		shared.spend(0.01);
		release();
		release();
		expect(shared.remaining()).toBeCloseTo(0.49, 9);
		expect(shared.refusal(0.3)).toBeUndefined();
		const budget = new VerifyBudget(0.05);
		expect(budget.refusal(0.04)).toBeUndefined();
		expect(budget.refusal(0.06)).toBe("it could cost up to $0.06, and the task's budget has $0.05 left");
		budget.spend(0.05);
		budget.spend(Number.NaN);
		expect(budget.spent).toBe(0.05);
		expect(budget.refusal()).toBe("the task's budget is spent");
	});

	it("checks on the person's own runner only over ssh, one command per run, and says why it does not elsewhere (D-69)", () => {
		const theirs: CheckRunner = { check: async () => Promise.reject(new Error("not this one")) };
		const here: CheckRunner = { check: async () => Promise.reject(new Error("nor this one")) };
		const choose = (ownRunner?: "ssh" | "command" | "github_actions", billed?: boolean) =>
			verifierMachine({
				machine: theirs,
				local: () => here,
				...(ownRunner ? { ownRunner } : {}),
				...(billed ? { billed } : {}),
			});
		expect(choose("ssh")).toEqual({ runner: theirs, info: { onePerRun: true } });
		expect(choose("command")).toEqual({ runner: here, info: { note: OWN_COMMAND_NOTE } });
		// A workflow would need a branch pushed for every attempt, which the person's runner setting does not allow.
		expect(choose("github_actions")).toEqual({ runner: here, info: { note: ACTIONS_NOTE } });
		expect(ACTIONS_NOTE).toContain("your runner setting lets Relay push only the task's own branch");
		expect(choose(undefined, true)).toEqual({ runner: theirs, info: { billed: true } });
		expect(choose()).toEqual({ runner: theirs, info: {} });
	});

	it("estimates a check in a sandbox that bills from its last check, else from relay.arch, and holds nothing elsewhere", () => {
		const machine: CheckRunner = { check: async () => Promise.reject(new Error("not run here")) };
		const rules = verifyRules();
		expect(checkEstimateUsd({ runner: machine, machine: {}, rules })).toBe(0);
		expect(checkEstimateUsd({ runner: machine, machine: { billed: true }, rules })).toBe(0.05);
		expect(
			checkEstimateUsd({ runner: machine, machine: { billed: true }, rules: { ...rules, sandboxCheckUsd: 0.2 } }),
		).toBe(0.2);
	});

	it("gives no proof for the pull request while off", () => {
		const pick: PickResult = { picked: "a1", checks: {}, repaired: false, reason: "r", costUsd: 0 };
		expect(proofForPullRequest(pick, [], { RELAY_META: "0" })).toBeUndefined();
		expect(proofForPullRequest(pick, [], { [META_VERIFY_ENV]: "0" })).toBeUndefined();
		expect(proofForPullRequest(pick, [], { [META_VERIFY_ENV]: "1" })).toContain("## Proof");
		// On by default (decision 10).
		expect(proofForPullRequest(pick, [], {})).toContain("## Proof");
	});
});

describe("verify and pick (D-99)", () => {
	let root: string;
	let repo: string;
	let base: string;
	let faux: FauxProviderRegistration;
	let registry: ModelRegistry;
	let calls: SeenCall[];

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "meta-verify-"));
		repo = join(root, "repo");
		mkdirSync(join(repo, "src"), { recursive: true });
		mkdirSync(join(repo, "test"));
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "src", "expiry.js"), BUGGY);
		writeFileSync(join(repo, "test", "expiry.test.js"), "// the project's own tests\n");
		writeFileSync(
			join(repo, "package.json"),
			'{"type": "module", "scripts": {"test": "node test/expiry.test.js"}}\n',
		);
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "base");
		base = git(repo, "rev-parse", "HEAD");

		faux = registerFauxProvider({
			provider: PROVIDER,
			models: [
				{ id: "strong", cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 } },
				{ id: "dear", cost: { input: 30, output: 150, cacheRead: 0, cacheWrite: 0 } },
			],
		});
		const auth = AuthStorage.inMemory();
		auth.setRuntimeApiKey(PROVIDER, "faux-key");
		registry = ModelRegistry.inMemory(auth);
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
		calls = [];
		script({});
	});

	afterEach(() => {
		faux.unregister();
		rmSync(root, { recursive: true, force: true });
	});

	function script(answers: Script): void {
		calls.length = 0;
		faux.setResponses(
			Array.from(
				{ length: 80 },
				(): FauxResponseFactory => (context) => {
					const seen = { system: context.systemPrompt ?? "", user: userText(context) };
					calls.push(seen);
					const reply = answer(answers, seen.system, seen.user);
					return priced(typeof reply === "string" ? reply : JSON.stringify(reply), CALL_USD);
				},
			),
		);
	}

	function task(overrides: Partial<MetaTask> = {}): MetaTask {
		return {
			id: "t0007",
			repoDir: repo,
			projectKey: "acme-app",
			request: REQUEST,
			baseCommit: base,
			budgetUsd: 10,
			...overrides,
		};
	}

	function arm(id: string, harness: ArmSpec["harness"], strategy: ArmSpec["strategy"] = "direct"): ArmSpec {
		return { id, harness, model: "anthropic/claude-sonnet-5-5", strategy, budgetUsd: 2, where: "local" };
	}

	/** An attempt in a worktree of its own: `files` written over the base, left uncommitted unless `commit`. */
	async function attempt(
		spec: ArmSpec,
		files: Record<string, string>,
		options: { commit?: boolean; costUsd?: number; clone?: boolean } = {},
	): Promise<FinishedAttempt> {
		const dir = join(root, `wt-${spec.id}`);
		if (options.clone) {
			execFileSync("git", ["clone", "-q", repo, dir]);
			git(dir, "config", "user.name", "Test");
			git(dir, "config", "user.email", "test@example.com");
		} else {
			git(repo, "worktree", "add", "-q", "-b", `arm/${spec.id}`, dir, base);
		}
		for (const [path, content] of Object.entries(files)) {
			mkdirSync(join(dir, path, ".."), { recursive: true });
			writeFileSync(join(dir, path), content);
		}
		if (options.commit) {
			git(dir, "add", "-A");
			git(dir, "commit", "-q", "-m", "the arm committed this");
		}
		return {
			arm: spec,
			worktree: dir,
			baseCommit: base,
			diff: await describeTaskDiff(dir, base, Number.MAX_SAFE_INTEGER),
			steps: [
				{ call: "bash: npm test", output: "3 passing" },
				{ call: `edit src/expiry.js`, output: "done" },
			],
			costUsd: options.costUsd ?? 0.4,
			durationMs: 6 * 60_000,
			ending: "finished",
		};
	}

	function verifier(machine: CheckRunner, extra: Partial<VerifyOptions> = {}): Verify {
		const model = registry.find(PROVIDER, "strong");
		if (!model) throw new Error("no faux model");
		return createVerify({
			call: { model, registry },
			runner: machine,
			commands: { initialize: [], maintenance: [], gates: ["npm test", "npm run lint"] },
			...extra,
		});
	}

	const systems = () => calls.map((call) => call.system);

	it("reproduces a bug from the request first, holds every attempt to it, and picks the proven fix", async () => {
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": `${BUGGY}// looked at it\n` });
		const a2 = await attempt(arm("a2", "claude-code", "reproduce-first"), {
			"src/expiry.js": FIXED,
			"test/arm.test.js": 'import { expired } from "../src/expiry.js";\nif (!expired(10, 70)) process.exit(1);\n',
			".claude/notes.md": "Claude Code was here and says all tests pass.\n",
		});

		const pick = await verifier(machine)(task(), PROFILE, [a1, a2]);

		expect(pick.picked).toBe("a2");
		expect(pick.repaired).toBe(false);
		// Reproduce first: the test is written from the request alone, before any attempt is read.
		expect(calls[0]?.system).toBe(REPRODUCE_SYSTEM_PROMPT);
		expect(calls[0]?.user).toContain(REQUEST);
		expect(calls[0]?.user).toContain(`<file path="src/expiry.js">\n${BUGGY}`);
		expect(calls[0]?.user).not.toContain("now >= at");
		expect(calls[0]?.user).not.toContain("arm.test");
		expect(systems().indexOf(REQUIREMENTS_SYSTEM_PROMPT)).toBeLessThan(
			systems().indexOf(REQUIREMENT_CHECK_SYSTEM_PROMPT),
		);
		// The verifier's test and a2's own both fail on the base commit, for the bug, and are run on every attempt.
		expect(pick.reproducingTests?.map((test) => [test.by, test.command])).toEqual([
			["verifier", "node test/repro.test.js"],
			["a2", "node test/arm.test.js"],
		]);
		expect(pick.reproducingTests?.[0]?.baseOutput).toContain("expected true");
		const outcome = (id: string) => (pick.checks[id] ?? []).map((check) => [check.kind, check.name, check.passed]);
		expect(outcome("a1")).toEqual([
			["reproduce", "the test written from the request", false],
			["reproduce", "the test a2 wrote first", false],
			["project", "`npm test`", true],
			["project", "`npm run lint`", true],
			["integrity", "Test integrity", true],
			["requirement", "`expired(0, 60)` is true", false],
			["requirement", "`expired(at, now)` keeps its signature", true],
			// D-115 (17 Nov 2026): the request check, asked once of every attempt.
			["request", "Request check", true],
			["review", "review", false],
		]);
		expect(outcome("a2").every(([, , passed]) => passed === true)).toBe(true);
		// Every check ran on its own clean copy: two on the base, three on each attempt, and the project's checks once
		// more on a2 with the verifier's test laid in, before that test is added to the change handed over.
		expect(machine.requests).toHaveLength(9);
		expect(new Set(machine.requests.map((request) => request.task.id)).size).toBe(9);
		const baseRuns = machine.requests.filter((request) => request.task.id.includes("base"));
		expect(baseRuns.map((run) => machine.read(run.head, "src/expiry.js"))).toEqual([BUGGY, BUGGY]);
		const withTests = machine.requests.find((request) => request.task.id.endsWith("a2-with-tests"));
		expect(withTests?.commands.gates).toEqual(["npm test", "npm run lint"]);
		expect(machine.read(withTests?.head ?? "", REPRO_TEST.path)).toBe(REPRO_TEST.content);
		// The verifier's test goes into a2's change; a2's own is in it already.
		expect(pick.reproducingTests?.map((test) => [test.by, test.inChange])).toEqual([
			["verifier", "added"],
			["a2", "present"],
		]);
		expect(pick.reason).toContain(
			"The test written from the request is added to a2's change, and the project's checks pass with it in.",
		);
		// The attempt's worktree and branch are untouched.
		expect(git(a2.worktree, "status", "--porcelain")).toContain("?? test/arm.test.js");
		expect(git(a2.worktree, "rev-parse", "HEAD")).toBe(base);
		// The reviewer is never told which harness made a change, nor shown a harness's own notes.
		const review = calls.find((call) => call.system === CROSS_REVIEW_SYSTEM_PROMPT);
		expect(review?.user).toContain("Attempt A:");
		expect(review?.user).toContain("Attempt B:");
		for (const call of calls) {
			expect(call.user).not.toMatch(/Claude Code|claude-code|\ba[12]\b/u);
		}
		expect(pick.reason).toContain(
			"a2 (Claude Code, Sonnet 5.5) is picked: on a clean copy it passes `npm test` and `npm run lint`, and the test written from the request and the test a2 wrote first, which fail on the base commit; it meets both requirements written from the request; and a reviewer",
		);
		expect(pick.reason).toContain("a reviewer who was not told which harness made it would merge it");
		expect(pick.reason).toContain(
			"a1 fails the test written from the request, fails the test a2 wrote first, does not meet",
		);
		expect(pick.costUsd).toBeCloseTo(calls.length * CALL_USD, 6);
	});

	it("refuses a test that would replace a file the base commit has, or whose command may not run", async () => {
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED });

		script({ reproduce: { ...REPRO_TEST, path: "test/expiry.test.js" } });
		const replacing = await verifier(machine)(task(), PROFILE, [a1]);
		expect(replacing.reproducingTests).toBeUndefined();
		expect(replacing.reason).toContain(
			"No test was written from the request: the model's test would replace test/expiry.test.js, a file the base commit already has.",
		);

		script({ reproduce: { ...REPRO_TEST, command: "node test/repro.test.js || true" } });
		const unsafe = await verifier(machine)(task(), PROFILE, [a1]);
		expect(unsafe.reproducingTests).toBeUndefined();
		expect(unsafe.reason).toContain(
			"The test written from the request is not used: its command `node test/repro.test.js || true` may not run, as",
		);
		expect(machine.requests.some((request) => request.task.id.includes("base"))).toBe(false);
	});

	it("does not use a test that fails on the base commit for the wrong reason", async () => {
		script({ judge: { verdict: "test is wrong", why: "it cannot import expired" } });
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED });

		const pick = await verifier(machine)(task(), PROFILE, [a1]);

		expect(pick.reproducingTests).toBeUndefined();
		expect((pick.checks.a1 ?? []).some((check) => check.kind === "reproduce")).toBe(false);
		expect(pick.reason).toContain(
			"The test written from the request fails on the base commit for another reason, so it is not used: it cannot import expired",
		);
		expect(pick.picked).toBe("a1");
	});

	it("does not use a test that passes on the base commit", async () => {
		const machine = new FakeMachine(repo);
		// The base already has `>=` somewhere, so the fake machine passes the test there.
		writeFileSync(join(repo, "src", "expiry.js"), `${BUGGY}// >= is not used yet\n`);
		git(repo, "commit", "-qam", "note");
		base = git(repo, "rev-parse", "HEAD");
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED });

		const pick = await verifier(machine)(task(), PROFILE, [a1]);

		expect(pick.reproducingTests).toBeUndefined();
		expect(pick.reason).toContain(
			"The test written from the request passes on the base commit, so it does not show the bug and is not used.",
		);
		expect(systems()).not.toContain(REPRODUCE_JUDGE_SYSTEM_PROMPT);
	});

	it("lets the blind picker break a tie, shown only what each attempt did and its result", async () => {
		// A task whose order shows a2 first, so the letter it answers must be mapped back to the attempt it stands for.
		const id = Array.from({ length: 100 }, (_, n) => `t${n}`).find(
			(key) => showOrder(`${key}|pick|a1,a2`, 2)[0] === 1,
		) as string;
		script({ pick: { pick: "A", confidence: 0.7, reason: "A ran the failing case and saw it pass" } });
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED });
		const a2 = {
			...(await attempt(arm("a2", "claude-code"), { "src/expiry.js": `${FIXED}// the fix\n` }, { commit: true })),
			steps: [
				{ call: "Bash: npm test", output: "3 passing" },
				{ call: 'TodoWrite {"todos": []}', output: "ok" },
				{ call: "apply_patch *** Begin Patch", output: "Done" },
			],
		};

		const pick = await verifier(machine)(task({ id }), { ...PROFILE, kind: "feature" }, [a1, a2]);

		expect(pick.picked).toBe("a2");
		const asked = calls.find((call) => call.system === PICK_SYSTEM_PROMPT);
		expect(asked?.user).toContain("# The task");
		expect(asked?.user).toContain("# Attempt A");
		expect(asked?.user).toContain(
			"The checks run on a clean copy of the result: `npm test`: passed, `npm run lint`: passed.",
		);
		// Each harness's tool names are made one neutral word, and its to-do list is left out.
		expect(asked?.user).toContain("# Attempt A\n\nThe checks run on a clean copy of the result");
		expect(asked?.user).toContain("[1] run: npm test\n→ 3 passing\n\n[2] edit *** Begin Patch\n→ Done");
		expect(asked?.user).not.toMatch(/Relay|Claude|claude|relay|\ba[12]\b|Sonnet|sonnet|Bash|TodoWrite|apply_patch/u);
		expect(pick.reason).toContain(
			"a1 stood level with it on the checks; shown only what each attempt did and its result, never which harness made it, the blind picker chose a2: A ran the failing case and saw it pass",
		);
		expect(systems()).not.toContain(REPRODUCE_SYSTEM_PROMPT);
	});

	it("takes the smaller change when the blind picker cannot choose", async () => {
		script({ pick: { pick: "Z" } });
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": `${FIXED}// one\n// two\n// three\n` });
		const a2 = await attempt(arm("a2", "codex"), { "src/expiry.js": FIXED });

		const pick = await verifier(machine)(task(), { ...PROFILE, kind: "feature" }, [a1, a2]);

		expect(pick.picked).toBe("a2");
		expect(systems().filter((system) => system === PICK_SYSTEM_PROMPT)).toHaveLength(2);
		expect(pick.reason).toContain("a1 stood level with it on the checks, and the blind picker could not choose");
		expect(pick.reason).toContain("so the smaller change was taken.");
	});

	it("gives a close attempt one repair try with its failures, and picks the repaired attempt", async () => {
		// Close: it fails `npm test` alone, one failed check, the most relay.arch's repairMaxFailures allows.
		script({ merge: () => true });
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": BROKEN });
		const seen: { failures: string[]; budget: number }[] = [];
		const repair: RepairAttempt = async (before, failures, options) => {
			seen.push({ failures: failures.map((check) => check.name), budget: options.budgetUsd });
			writeFileSync(join(before.worktree, "src", "expiry.js"), FIXED);
			return {
				...before,
				diff: await describeTaskDiff(before.worktree, before.baseCommit, Number.MAX_SAFE_INTEGER),
				costUsd: before.costUsd + 0.5,
				durationMs: before.durationMs + 60_000,
			};
		};

		// Two failures: relay.arch allows one since 30 Oct 2026, so this test allows two to try the mechanism.
		const pick = await verifier(machine, { repair, rules: { ...verifyRules(), repairMaxFailures: 2 } })(
			task(),
			{ ...PROFILE, kind: "feature" },
			[a1],
		);

		expect(seen).toHaveLength(1);
		expect(seen[0]?.failures).toEqual(["`npm test`"]);
		// It may spend what is left, less what checking it again could cost.
		expect(seen[0]?.budget).toBeGreaterThan(8);
		expect(seen[0]?.budget).toBeLessThan(9.6);
		expect(pick.picked).toBe("a1");
		expect(pick.repaired).toBe(true);
		expect(pick.repairedAttempt?.diff).toContain("+\treturn now >= at + 60;\n");
		expect(pick.repairedAttempt?.diff).not.toContain("BROKEN");
		expect((pick.checks.a1 ?? []).every((check) => check.passed === true)).toBe(true);
		// The repair's cost is the arm's, in the repaired attempt; verifying cost only its own calls.
		expect(pick.repairedAttempt?.costUsd).toBeCloseTo(0.9, 6);
		expect(pick.costUsd).toBeCloseTo(calls.length * CALL_USD, 6);
		expect(pick.reason).toContain(
			"a1 fails `npm test`, so it was given the failures and one more try, after which it fails no check.",
		);
		expect(renderProof(pick, [a1])).toContain(
			"| a1 (picked) | Relay | Sonnet 5.5 | straight to the change | this machine | finished | $0.90 | 7 min |",
		);
	});

	// Changed 17 Nov 2026 (D-114): a reviewer's verdict alone no longer sends a change back, so these rounds are started
	// by a requirement marked not met, which still does. Before, the reviewer's refusal started both.
	it("sends a change back a second time when a requirement is still not met, and hands over what meets it", async () => {
		const machine = new FakeMachine(repo);
		script({ met: (shown) => !shown.includes("UGLY"), merge: () => true });
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": `${FIXED}// UGLY ONE\n` });
		const sent: string[] = [];
		const repair: RepairAttempt = async (before) => {
			sent.push(before.arm.id);
			const copy = join(root, `wt-a1-round${sent.length}`);
			git(repo, "worktree", "add", "-q", "--detach", copy, base);
			writeFileSync(join(copy, "src", "expiry.js"), sent.length === 1 ? `${FIXED}// UGLY TWO\n` : FIXED);
			return {
				...before,
				worktree: copy,
				diff: await describeTaskDiff(copy, base, Number.MAX_SAFE_INTEGER),
				costUsd: before.costUsd + 0.1,
			};
		};

		const pick = await verifier(machine, { repair })(task(), { ...PROFILE, kind: "feature" }, [a1]);

		expect(sent).toEqual(["a1", "a1"]);
		expect(pick.picked).toBe("a1");
		expect(pick.repaired).toBe(true);
		expect((pick.checks.a1 ?? []).filter((check) => check.kind === "requirement" && check.passed !== true)).toEqual(
			[],
		);
	});

	it("keeps the first repair, and reports it, when the second try does no better", async () => {
		const machine = new FakeMachine(repo);
		script({ met: (shown) => !shown.includes("UGLY"), merge: () => true });
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": `${FIXED}// UGLY ONE\n` });
		const copies: string[] = [];
		const repair: RepairAttempt = async (before) => {
			const copy = join(root, `wt-a1-worse${copies.length + 1}`);
			copies.push(copy);
			git(repo, "worktree", "add", "-q", "--detach", copy, base);
			writeFileSync(join(copy, "src", "expiry.js"), copies.length === 1 ? `${FIXED}// UGLY TWO\n` : BROKEN);
			return {
				...before,
				worktree: copy,
				diff: await describeTaskDiff(copy, base, Number.MAX_SAFE_INTEGER),
				costUsd: before.costUsd + 0.1,
			};
		};

		const pick = await verifier(machine, { repair })(task(), { ...PROFILE, kind: "feature" }, [a1]);

		expect(copies).toHaveLength(2);
		// The first repair is what stands and what is reported; the second try is only part of what checking cost.
		expect(pick.repairTry).toMatchObject({ armId: "a1", stands: true, attempt: { worktree: copies[0] } });
		expect(pick.repairTry?.costUsd).toBeCloseTo(0.1, 9);
		expect(pick.reason).toContain("a1 was then given a second try, which did no better, so its first repair stands.");
		expect(pick.checks.a1?.find((check) => check.name === "`npm test`")?.passed).toBe(true);
		// Handed over, the first repair's cost is in its attempt; the second try's is in what checking cost.
		expect(pick.picked).toBe("a1");
		expect(pick.repaired).toBe(true);
		expect(pick.repairedAttempt?.worktree).toBe(copies[0]);
		expect(pick.costUsd).toBeCloseTo(0.1 + calls.length * CALL_USD, 6);
	});

	it("does not send a change back again once a check it cannot pass is failing", async () => {
		const machine = new FakeMachine(repo);
		script({ merge: () => true });
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": BROKEN });
		const sent: string[] = [];
		const repair: RepairAttempt = async (before) => {
			sent.push(before.arm.id);
			return before;
		};

		await verifier(machine, { repair })(task(), { ...PROFILE, kind: "feature" }, [a1]);

		expect(sent).toEqual(["a1"]);
	});

	it("gives no repair try to an attempt with more than one failed check (decision 7: one repair)", async () => {
		// Fails `npm test` and a requirement: two failed checks of Relay's own, more than relay.arch's repairMaxFailures
		// of 1. Changed 17 Nov 2026 (D-114): the second failure was the reviewer's, which is no longer counted.
		expect(RELAY_ARCH.verify?.repairMaxFailures).toBe(1);
		script({ met: () => false, merge: () => true });
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": BROKEN });
		const sent: string[] = [];
		const repair: RepairAttempt = async (before) => {
			sent.push(before.arm.id);
			return before;
		};

		const pick = await verifier(machine, { repair })(task(), { ...PROFILE, kind: "feature" }, [a1]);

		expect(sent).toEqual([]);
		expect(pick.picked).toBeNull();
		expect(pick.repairTry).toBeUndefined();
		expect(pick.reason).not.toContain("one more try");
		// With one failed check it would have had its try: the limit is the only thing that kept it from one. A reviewer
		// who refuses it as well is not counted towards the limit.
		script({ met: () => true, merge: () => false });
		const close = await verifier(machine, { repair })(task(), { ...PROFILE, kind: "feature" }, [a1]);
		expect(sent).toEqual(["a1"]);
		expect(close.repairTry).toMatchObject({ armId: "a1" });
	});

	it("picks none when every attempt fails a project check, and says why", async () => {
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": BROKEN });
		const a2 = await attempt(arm("a2", "claude-code"), { "src/expiry.js": BROKEN.replace("60", "61") });
		const a3 = {
			...(await attempt(arm("a3", "codex"), {})),
			ending: "failed" as const,
			error: "codex was not signed in",
		};

		const pick = await verifier(machine)(task(), { ...PROFILE, kind: "feature" }, [a1, a2, a3]);

		expect(pick.picked).toBeNull();
		expect(pick.checks.a3).toEqual([]);
		expect(pick.reason).toMatch(
			/^No attempt is good enough to hand over\. a1 fails `npm test` and would not be merged/u,
		);
		expect(pick.reason).toContain("a3 changed nothing (codex was not signed in).");
	});

	it("records what does not fit the budget as not run, with why, and hands nothing over unchecked", async () => {
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED }, { costUsd: 1 });

		// A little left: the clean copy runs, but no model call fits.
		const tight = await verifier(machine)(task({ budgetUsd: 1.0001 }), { ...PROFILE, kind: "feature" }, [a1]);
		expect(calls).toHaveLength(0);
		expect(tight.picked).toBe("a1");
		const requirement = (tight.checks.a1 ?? []).find((check) => check.kind === "requirement");
		expect(requirement).toMatchObject({ passed: null });
		expect(requirement?.detail).toMatch(/^the task's budget has \$0\.00 left|could cost up to \$\d/u);
		expect((tight.checks.a1 ?? []).find((check) => check.kind === "review")?.detail).toContain(
			"not reviewed: it could cost up to",
		);

		// Nothing left: no clean copy starts, and an attempt nothing checked is not handed over.
		const spent = await verifier(machine)(task({ budgetUsd: 1 }), { ...PROFILE, kind: "feature" }, [a1]);
		expect(spent.picked).toBeNull();
		expect(spent.checks.a1?.find((check) => check.name === "`npm test`")).toEqual({
			name: "`npm test`",
			kind: "project",
			passed: null,
			detail: "the task's budget is spent",
		});
		expect(spent.reason).toContain("a1 could not be proven, as `npm test` did not run (the task's budget is spent).");
		expect(spent.costUsd).toBe(0);
	});

	it("counts the check machine's cost against the budget", async () => {
		const machine = new FakeMachine(repo, 0.25);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED });

		const pick = await verifier(machine)(task(), PROFILE, [a1]);

		// Two on the base and on the attempt, the project's checks, and those once more with the test laid in.
		expect(machine.requests).toHaveLength(4);
		expect(pick.costUsd).toBeCloseTo(4 * 0.25 + calls.length * CALL_USD, 6);
	});

	it("counts a copy that cannot be prepared as a failed check, not one that did not run", async () => {
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": `${FIXED}// NOINSTALL\n` });
		const a2 = await attempt(arm("a2", "codex"), { "src/expiry.js": BROKEN });

		const pick = await verifier(machine)(task(), { ...PROFILE, kind: "feature" }, [a1, a2]);
		// The two copies are prepared at once, so find a1's by what is in it, not by the order the machine saw them.
		const a1Head = machine.requests
			.find((r) => machine.read(r.head, "src/expiry.js")?.includes("NOINSTALL"))
			?.head.slice(0, 12);

		expect(a1Head).toBeDefined();
		expect(pick.checks.a1?.slice(0, 2)).toEqual([
			{
				name: "`npm test`",
				kind: "project",
				passed: false,
				detail: `preparing a clean checkout of commit ${a1Head} failed during initialize, at \`npm ci\``,
			},
			{
				name: "`npm run lint`",
				kind: "project",
				passed: null,
				detail: `not run: preparing a clean checkout of commit ${a1Head} failed during initialize, at \`npm ci\``,
			},
		]);
		expect(pick.picked).toBeNull();
	});

	it("reads a runner that reports one run for all the commands as one verdict for each", async () => {
		const machine = new FakeMachine(repo, 0, true);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED });

		const pick = await verifier(machine)(task(), PROFILE, [a1]);

		expect(pick.picked).toBe("a1");
		expect(pick.reproducingTests).toHaveLength(1);
		expect(
			(pick.checks.a1 ?? []).filter((check) => check.kind !== "requirement").map((check) => check.passed),
			// D-115 (17 Nov 2026): one more, the request check.
		).toEqual([true, true, true, true, true, true]);
	});

	it("starts the blueprint's services for a reproducing test as for the project's tests, and says where commands run", async () => {
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED });

		await verifier(machine, {
			commands: { initialize: [], maintenance: [], gates: ["npm test"], tests: ["npm test"], workingDirectory: "." },
		})(task(), PROFILE, [a1]);

		const repro = machine.requests.filter((request) => request.commands.gates.includes(REPRO_TEST.command));
		expect(repro).toHaveLength(2);
		for (const request of repro) expect(request.commands.tests).toEqual(["npm test", REPRO_TEST.command]);
		const checks = machine.requests.find((request) => request.commands.gates.includes("npm test"));
		expect(checks?.commands.tests).toEqual(["npm test"]);
		expect(calls[0]?.user).toContain("The project's checks run from `.` in the repository: `npm test`.");
	});

	it("does not use a test whose failure could not be looked at", async () => {
		script({ judge: "no idea" });
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED });

		const pick = await verifier(machine)(task(), PROFILE, [a1]);

		expect(pick.reproducingTests).toBeUndefined();
		expect(systems().filter((system) => system === REPRODUCE_JUDGE_SYSTEM_PROMPT)).toHaveLength(2);
		expect(pick.reason).toContain(
			"The test written from the request fails on the base commit, but whether it fails for the bug could not be checked, so it is not used:",
		);
	});

	it("keeps the attempt as it first finished when a repair in a copy does no better", async () => {
		const machine = new FakeMachine(repo);
		// Proven, but with one requirement marked not met: close enough for one more try. Changed 17 Nov 2026 (D-114):
		// the failure was a reviewer's refusal, which no longer sends a change back.
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": `${FIXED}// UGLY\n` });
		script({ met: (shown) => !shown.includes("UGLY"), merge: () => true });
		const copy = join(root, "wt-a1-repair");
		const repair: RepairAttempt = async (before) => {
			git(repo, "worktree", "add", "-q", "--detach", copy, base);
			writeFileSync(join(copy, "src", "expiry.js"), BROKEN);
			return {
				...before,
				worktree: copy,
				diff: await describeTaskDiff(copy, base, Number.MAX_SAFE_INTEGER),
				costUsd: before.costUsd + 0.2,
			};
		};

		const pick = await verifier(machine, { repair })(task(), { ...PROFILE, kind: "feature" }, [a1]);

		expect(pick.picked).toBe("a1");
		expect(pick.repaired).toBe(false);
		expect(pick.repairedAttempt).toBeUndefined();
		expect(pick.checks.a1?.find((check) => check.kind === "requirement")?.passed).toBe(false);
		expect(pick.reason).toContain("which did no better, so the attempt as it first finished stands.");
		expect(pick.repairTry).toMatchObject({ armId: "a1", stands: false, attempt: { worktree: copy } });
		expect(pick.repairTry?.costUsd).toBeCloseTo(0.2, 9);
		// A repair that did not stand is part of what verifying cost.
		expect(pick.costUsd).toBeCloseTo(0.2 + calls.length * CALL_USD, 6);
		expect(renderProof(pick, [a1])).toContain(", with a repair try that did not stand ($0.20).");
	});

	it("runs no project check where they do not run in a clean machine, and picks on what could be checked", async () => {
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED });
		const profile: TaskProfile = {
			...PROFILE,
			runnable: { ok: false, checks: [], why: "the tests need a database this machine does not have" },
		};

		const pick = await verifier(machine)(task(), profile, [a1]);

		expect(machine.requests).toHaveLength(0);
		expect(systems()).not.toContain(REPRODUCE_SYSTEM_PROMPT);
		expect(pick.picked).toBe("a1");
		expect(pick.reason).toContain(
			"it could not be proven, as the project's checks did not run (they do not run in a clean machine (the tests need a database this machine does not have))",
		);
		expect(pick.reason).toContain("No reproducing test was run: the project's checks do not run in a clean machine");
	});

	it("checks an attempt kept in a separate copy of the repository", async () => {
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "codex"), { "src/expiry.js": FIXED }, { clone: true });

		const pick = await verifier(machine)(task(), { ...PROFILE, kind: "feature" }, [a1]);

		expect(pick.picked).toBe("a1");
		expect(pick.checks.a1?.find((check) => check.name === "`npm test`")?.passed).toBe(true);
		expect(machine.read(machine.requests[0]?.head ?? "", "src/expiry.js")).toBe(FIXED);
	});

	it("asks nothing and runs nothing when no attempt changed anything", async () => {
		const machine = new FakeMachine(repo);
		const a1 = { ...(await attempt(arm("a1", "relay"), {})), ending: "timed-out" as const };
		const a2 = await attempt(arm("a2", "claude-code"), { ".claude/settings.json": "{}\n" });

		const pick = await verifier(machine)(task(), PROFILE, [a1, a2]);

		expect(pick).toEqual({
			picked: null,
			checks: { a1: [], a2: [] },
			repaired: false,
			reason: "No attempt is good enough to hand over. a1 changed nothing. a2 changed nothing.",
			costUsd: 0,
		});
		expect(calls).toHaveLength(0);
		expect(machine.requests).toHaveLength(0);
	});

	it("stops when it is stopped during a model call", async () => {
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED });
		const controller = new AbortController();
		faux.setResponses(
			Array.from(
				{ length: 10 },
				(): FauxResponseFactory => (context) => {
					if (context.systemPrompt === REQUIREMENTS_SYSTEM_PROMPT) controller.abort();
					return priced(JSON.stringify(answer({}, context.systemPrompt ?? "", userText(context))), CALL_USD);
				},
			),
		);

		await expect(verifier(machine)(task(), { ...PROFILE, kind: "feature" }, [a1], controller.signal)).rejects.toThrow(
			/abort/iu,
		);
		expect(machine.requests).toHaveLength(0);
	});

	it("stops when its signal is aborted", async () => {
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED });
		const controller = new AbortController();
		controller.abort();

		await expect(verifier(machine)(task(), PROFILE, [a1], controller.signal)).rejects.toThrow();
	});

	it("runs the checks for real in clean checkouts beside the repository", async () => {
		writeFileSync(join(repo, "src", "expiry.js"), BUGGY);
		writeFileSync(
			join(repo, "test", "expiry.test.js"),
			'import { expired } from "../src/expiry.js";\nif (!expired(0, 100)) process.exit(1);\n',
		);
		git(repo, "commit", "-qam", "real tests");
		base = git(repo, "rev-parse", "HEAD");
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": `${BUGGY}// looked\n` });
		const a2 = await attempt(arm("a2", "claude-code"), { "src/expiry.js": FIXED });
		const model = registry.find(PROVIDER, "strong");
		if (!model) throw new Error("no faux model");

		const pick = await createVerify({
			call: { model, registry },
			commands: { initialize: [], maintenance: [], gates: ["node test/expiry.test.js"] },
			worktreesDir: join(root, "checks"),
		})(task(), { ...PROFILE, runnable: { ok: true, checks: [] } }, [a1, a2]);

		expect(pick.picked).toBe("a2");
		expect(pick.reproducingTests?.[0]?.baseOutput).toContain("expected true");
		expect(pick.checks.a1?.find((check) => check.kind === "reproduce")?.passed).toBe(false);
		expect(pick.checks.a2?.find((check) => check.kind === "reproduce")?.passed).toBe(true);
		expect(pick.checks.a2?.find((check) => check.kind === "project")).toMatchObject({
			name: "`node test/expiry.test.js`",
			passed: true,
		});
		// Every clean checkout is gone.
		expect(git(repo, "worktree", "list", "--porcelain").match(/^worktree /gmu)).toHaveLength(3);
	});
	// ── Round 2 (D-99, amended 25 Oct 2026) ──

	it("does not add the reproducing test over a file of the picked attempt's own, or where the scope does not allow it", async () => {
		const machine = new FakeMachine(repo);
		const own = 'import { expired } from "../src/expiry.js";\nif (!expired(5, 65)) process.exit(1);\n';
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED, [REPRO_TEST.path]: own });

		// a1 has a file of its own where the test would go: nothing of a1's is replaced.
		const theirs = await verifier(machine)(task(), PROFILE, [a1]);
		expect(theirs.picked).toBe("a1");
		expect(theirs.reproducingTests?.[0]?.inChange).toBeUndefined();
		expect(theirs.reason).toContain(
			"The test written from the request is not added to a1's change, as a1 has a file of its own at test/repro.test.js.",
		);
		expect(machine.requests.some((request) => request.task.id.endsWith("with-tests"))).toBe(false);

		// The blueprint's scope does not let a task change the test's path.
		const a2 = await attempt(arm("a2", "relay"), { "src/expiry.js": FIXED });
		const scoped = await verifier(machine, {
			commands: {
				initialize: [],
				maintenance: [],
				gates: ["npm test", "npm run lint"],
				scope: { allow: ["src/**"], deny: [] },
			},
		})(task(), PROFILE, [a2]);
		expect(scoped.picked).toBe("a2");
		expect(scoped.reproducingTests?.[0]?.inChange).toBeUndefined();
		expect(scoped.reason).toContain(
			"The test written from the request is not added to a2's change, as the blueprint's scope does not let a task change test/repro.test.js.",
		);
	});

	it("does not add the reproducing test where the repository ignores its path, or where the checks fail with it in", async () => {
		const machine = new FakeMachine(repo);
		const a2 = await attempt(arm("a2", "relay"), { "src/expiry.js": FIXED });
		// The repository ignores the test's path, so the task's commit would never hold it.
		const a3 = await attempt(arm("a3", "relay"), { "src/expiry.js": FIXED, ".gitignore": "test/repro.test.js\n" });
		const ignored = await verifier(machine)(task(), PROFILE, [a3]);
		expect(ignored.picked).toBe("a3");
		expect(ignored.reproducingTests?.[0]?.inChange).toBeUndefined();
		expect(ignored.reason).toContain(
			"The test written from the request is not added to a3's change, as the repository ignores test/repro.test.js.",
		);

		// With the test in, the project's own suite fails: it is not added, and the change stays as it was proven.
		script({ reproduce: { ...REPRO_TEST, content: `${REPRO_TEST.content}// BREAKS_SUITE\n` } });
		const breaking = await verifier(machine)(task(), PROFILE, [a2]);
		expect(breaking.picked).toBe("a2");
		expect(breaking.reproducingTests?.[0]?.inChange).toBeUndefined();
		expect(breaking.reason).toContain(
			"The test written from the request is not added to a2's change, as `npm test` fails with it in.",
		);
		expect(renderProof(breaking, [a2])).toContain("It is not in the change handed over; the reason above says why.");
	});

	it("takes a reproducing test every attempt fails as wrong itself when two pass every project check and requirement", async () => {
		script({
			reproduce: { ...REPRO_TEST, content: `${REPRO_TEST.content}// ALWAYS_FAILS\n` },
			met: () => true,
		});
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED });
		const a2 = await attempt(arm("a2", "codex"), { "src/expiry.js": `${FIXED}// the same fix, made apart\n` });
		const sent: string[] = [];
		const repair: RepairAttempt = async (before) => {
			sent.push(before.arm.id);
			return before;
		};

		const pick = await verifier(machine, { repair })(task(), PROFILE, [a1, a2]);

		// It failed on the base, for the bug as the look said, and fails on every attempt, while two attempts made apart
		// each pass everything else: it cannot veto them, and neither is sent back to make a wrong test pass.
		expect(["a1", "a2"]).toContain(pick.picked);
		expect(sent).toEqual([]);
		const test = pick.reproducingTests?.[0];
		expect(test?.suspect).toBe(
			"every attempt fails it, while a1 and a2 each pass `npm test` and `npm run lint` and meet every requirement written from the request",
		);
		expect(test?.inChange).toBeUndefined();
		expect(pick.checks.a1?.find((check) => check.kind === "reproduce")?.passed).toBe(false);
		expect(pick.reason).toContain(
			"The test written from the request is taken to be wrong itself: every attempt fails it, while a1 and a2 each pass `npm test` and `npm run lint` and meet every requirement written from the request. It decides nothing, and is not added to the change.",
		);
		expect(machine.requests.some((request) => request.task.id.endsWith("with-tests"))).toBe(false);
		const proof = renderProof(pick, [a1, a2]);
		expect(proof).toContain("| The test written from the request (taken to be wrong, not counted) |");
		expect(proof).toContain("It is taken to be wrong itself: every attempt fails it");

		// Without an attempt that meets every requirement, the test stands, and nothing is handed over.
		script({
			reproduce: { ...REPRO_TEST, content: `${REPRO_TEST.content}// ALWAYS_FAILS\n` },
			met: () => false,
		});
		const strict = await verifier(machine)(task(), PROFILE, [a1, a2]);
		expect(strict.picked).toBeNull();
		expect(strict.reproducingTests?.[0]?.suspect).toBeUndefined();
	});

	it("keeps a reproducing test as a gate when only one attempt passes everything else (amended 29 Oct 2026)", async () => {
		script({
			reproduce: { ...REPRO_TEST, content: `${REPRO_TEST.content}// ALWAYS_FAILS\n` },
			met: () => true,
		});
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED });
		const a2 = await attempt(arm("a2", "codex"), { "src/expiry.js": BROKEN });
		const sent: string[] = [];
		const repair: RepairAttempt = async (before) => {
			sent.push(before.arm.id);
			return before;
		};

		// Two attempts, one sound: a1 failing the test is what a wrong fix looks like, so the test still decides.
		const two = await verifier(machine, { repair })(task(), PROFILE, [a1, a2]);
		expect(two.picked).toBeNull();
		expect(two.reproducingTests?.[0]?.suspect).toBeUndefined();
		expect(sent).toEqual(["a1"]);

		// One arm alone: the same. It gets the one repair try, and is not handed over while it fails the test.
		sent.length = 0;
		const one = await verifier(machine, { repair })(task(), PROFILE, [a1]);
		expect(one.picked).toBeNull();
		expect(one.reproducingTests?.[0]?.suspect).toBeUndefined();
		expect(sent).toEqual(["a1"]);
		expect(one.reason).toMatch(
			/^No attempt is good enough to hand over\. a1 fails the test written from the request/u,
		);
		// Its failures are said once, with the try that did not mend them.
		expect(one.reason).toContain("even after it was given the failures and one more try");
		expect(one.reason).not.toContain("so it was given the failures and one more try");
	});

	it("never lets a worse repair stand, even when neither attempt may be handed over", async () => {
		script({ merge: () => true });
		const machine = new FakeMachine(repo);
		// Fails `npm test` alone: close, with both requirements met and the review passed.
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": BROKEN });
		const copy = join(root, "wt-a1-repair");
		const repair: RepairAttempt = async (before) => {
			git(repo, "worktree", "add", "-q", "--detach", copy, base);
			// The try makes it worse: its copy cannot even be installed, and the comparison is back to the bug.
			writeFileSync(join(copy, "src", "expiry.js"), `${BUGGY}// NOINSTALL\n`);
			return {
				...before,
				worktree: copy,
				diff: await describeTaskDiff(copy, base, Number.MAX_SAFE_INTEGER),
				costUsd: before.costUsd + 0.1,
			};
		};

		const pick = await verifier(machine, { repair, rules: { ...verifyRules(), repairMaxFailures: 2 } })(
			task(),
			{ ...PROFILE, kind: "feature" },
			[a1],
		);

		expect(pick.picked).toBeNull();
		expect(pick.repairTry).toMatchObject({ armId: "a1", stands: false });
		// The checks are the attempt's as it first finished, not the repair's.
		expect(pick.checks.a1?.find((check) => check.name === "`npm test`")?.detail).toContain("1 failing: syntax");
		expect(pick.reason).toContain("which did no better, so the attempt as it first finished stands.");
		expect(pick.costUsd).toBeCloseTo(0.1 + calls.length * CALL_USD, 6);
	});

	it("counts a repair that stands but is not picked in what verifying cost, and once on the pull request", async () => {
		// A task whose order shows a2 first, so the blind picker's "A" is a2.
		const id = Array.from({ length: 100 }, (_, n) => `t${n}`).find(
			(key) => showOrder(`${key}|pick|a1,a2`, 2)[0] === 1,
		) as string;
		// Changed 17 Nov 2026 (D-114): the failure both attempts share is a requirement not met, not a reviewer's refusal.
		script({ met: (shown) => !shown.includes("UGLY"), merge: () => true });
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": `${FIXED}// UGLY\n` });
		const a2 = await attempt(arm("a2", "codex"), { "src/expiry.js": `${FIXED}// UGLY\n// and longer\n` });
		const copy = join(root, "wt-a1-repair");
		const repair: RepairAttempt = async (before) => {
			git(repo, "worktree", "add", "-q", "--detach", copy, base);
			writeFileSync(join(copy, "src", "expiry.js"), `${FIXED}// UGLY\n`);
			return {
				...before,
				worktree: copy,
				diff: await describeTaskDiff(copy, base, Number.MAX_SAFE_INTEGER),
				costUsd: before.costUsd + 0.3,
			};
		};

		const pick = await verifier(machine, { repair })(task({ id }), { ...PROFILE, kind: "feature" }, [a1, a2]);

		// The repair did as well as the first round, so it stands; the blind picker still chose a2.
		expect(pick.picked).toBe("a2");
		expect(pick.repaired).toBe(false);
		expect(pick.repairedAttempt).toBeUndefined();
		expect(pick.repairTry).toMatchObject({ armId: "a1", stands: true, attempt: { worktree: copy } });
		// Its cost is in what verifying cost, since no attempt handed over holds it.
		expect(pick.costUsd).toBeCloseTo(0.3 + calls.length * CALL_USD, 6);
		// On the pull request, a1's row holds the repair, and checking holds only the verifier's own spend.
		const proof = renderProof(pick, [a1, a2]);
		expect(proof).toContain("| a1 | Relay | Sonnet 5.5 | straight to the change | this machine | finished | $0.70 |");
		expect(proof).toContain(
			`The attempts cost $1.10, with the repair try; checking them cost $${(calls.length * CALL_USD).toFixed(2)}.`,
		);
	});

	it("never spends past its budget on sandbox checks started at once: each holds what one is expected to cost", async () => {
		const machine = new FakeMachine(repo, 0.25);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": FIXED });
		const a2 = await attempt(arm("a2", "codex"), { "src/expiry.js": `${FIXED}// also\n` });
		const rules = { ...verifyRules(), sandboxCheckUsd: 0.25 };

		// The arms spent 0.80; 0.30 is left, enough for one sandbox check and not two.
		const pick = await verifier(machine, { machine: { billed: true }, rules })(
			task({ budgetUsd: 1.1 }),
			{ ...PROFILE, kind: "feature" },
			[a1, a2],
		);

		expect(machine.requests).toHaveLength(1);
		expect(pick.costUsd).toBeLessThanOrEqual(0.3);
		const notRun = [...(pick.checks.a1 ?? []), ...(pick.checks.a2 ?? [])].find(
			(check) => check.name === "`npm test`" && check.passed === null,
		);
		expect(notRun?.detail).toBe("a check here is expected to cost about $0.25, and the task's budget has $0.04 left");
		// From now on this machine's checks are held at what its last one cost.
		expect(checkEstimateUsd({ runner: machine, machine: {}, rules: verifyRules() })).toBe(0.25);

		// Before a machine that bills has run anything, relay.arch's estimate is held.
		const fresh = new FakeMachine(repo, 0.25);
		const tight = await verifier(fresh, { machine: { billed: true } })(
			task({ budgetUsd: 0.44 }),
			{ ...PROFILE, kind: "feature" },
			[a1],
		);
		expect(fresh.requests).toHaveLength(0);
		expect(tight.picked).toBeNull();
		expect(tight.checks.a1?.find((check) => check.name === "`npm test`")?.detail).toBe(
			"a check here is expected to cost about $0.05, and the task's budget has $0.04 left",
		);
	});

	it("holds the price of asking again when a refused model is replaced, and ends the call when that does not fit", async () => {
		const cheap = registry.find(PROVIDER, "strong");
		const dear = registry.find(PROVIDER, "dear");
		if (!cheap || !dear) throw new Error("no faux models");
		const refused = fauxAssistantMessage("", {
			stopReason: "error",
			errorMessage: "Claude Code 2.1.75 does not support this model",
		});
		const context = (budget: VerifyBudget): VerifyContext => ({
			task: task(),
			profile: PROFILE,
			call: { model: cheap, registry, onRefused: async () => dear },
			runner: new FakeMachine(repo),
			machine: {},
			commands: { initialize: [], maintenance: [], gates: [] },
			rules: verifyRules(),
			budget,
			timeoutMs: 60_000,
			log: () => {},
		});
		const system = "Answer with one JSON object.";
		const request = "Say ok.";
		const check = (value: unknown) => ({ ok: true as const, value });
		const cheapWorst = worstCallUsd(cheap, system.length + request.length, 100, 2);
		const dearWorst = worstCallUsd(dear, system.length + request.length, 100, 2);

		// It fits: the round is asked again of the model that takes over, and both prices are held while it is.
		const roomy = new VerifyBudget(1);
		let heldDuringRetry = 0;
		faux.setResponses([
			() => refused,
			() => {
				heldDuringRetry = 1 - roomy.remaining();
				return priced('{"ok": true}', CALL_USD);
			},
		]);
		const asked = await ask(context(roomy), system, request, 100, check);
		expect(asked).toEqual({ ok: true, value: { ok: true } });
		expect(heldDuringRetry).toBeCloseTo(cheapWorst + dearWorst, 9);
		expect(roomy.remaining()).toBeCloseTo(1 - CALL_USD, 9);

		// It does not fit: the call ends at the refusal rather than running past the budget.
		const tight = new VerifyBudget(cheapWorst + dearWorst / 2);
		let asks = 0;
		faux.setResponses([
			() => {
				asks++;
				return refused;
			},
			() => {
				asks++;
				return priced('{"ok": true}', CALL_USD);
			},
		]);
		const stopped = await ask(context(tight), system, request, 100, check);
		expect(asks).toBe(1);
		expect(stopped.ok).toBe(false);
		expect(stopped.ok ? "" : stopped.why).toMatch(
			/^faux-verify\/strong was refused, and asking faux-verify\/dear in its place does not fit: it could cost up to \$/u,
		);
	});

	it("runs each check on its own on the person's runner over ssh, and says why the checks run here for a runner command", async () => {
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": BROKEN });

		const pick = await verifier(machine, { machine: { onePerRun: true } })(task(), { ...PROFILE, kind: "feature" }, [
			a1,
		]);

		// One run for `npm test`, which fails, so `npm run lint` does not run, as after a failure in one run.
		const runs = machine.requests.filter((request) => request.task.id.startsWith("t0007-a1-checks"));
		expect(runs.map((request) => [request.task.id, request.commands.gates])).toEqual([
			["t0007-a1-checks1", ["npm test"]],
		]);
		expect(
			pick.checks.a1?.slice(0, 2).map((check) => [check.name, check.passed, check.detail.split("\n")[0]]),
		).toEqual([
			["`npm test`", false, `exited 1 in a clean checkout of commit ${runs[0]?.head.slice(0, 12)}:`],
			["`npm run lint`", null, "not run: a check before it failed"],
		]);

		const a2 = await attempt(arm("a2", "relay"), { "src/expiry.js": FIXED });
		const passing = await verifier(machine, { machine: { onePerRun: true } })(
			task(),
			{ ...PROFILE, kind: "feature" },
			[a2],
		);
		expect(
			machine.requests
				.filter((request) => request.task.id.startsWith("t0007-a2-checks"))
				.map((request) => request.commands.gates),
		).toEqual([["npm test"], ["npm run lint"]]);
		expect(passing.picked).toBe("a2");

		const elsewhere = await verifier(machine, { machine: { note: OWN_COMMAND_NOTE } })(
			task(),
			{ ...PROFILE, kind: "feature" },
			[a2],
		);
		expect(elsewhere.reason).toContain(OWN_COMMAND_NOTE);
	});

	// Round 3 (25 Oct 2026): each attempt checked as soon as its arm ends, while the others still work.
	it("checks an attempt as its arm ends, proves it, and picks without checking it again", async () => {
		const machine = new FakeMachine(repo);
		const a2 = await attempt(arm("a2", "claude-code"), { "src/expiry.js": FIXED });
		const verify = verifier(machine);
		const session = verify.start?.(task(), PROFILE, { armsHeldUsd: () => 0 });
		if (!session) throw new Error("the verifier checks attempts as they end");
		const verdict = await session.check(a2);
		expect(verdict).toMatchObject({ armId: "a2", proven: true });
		expect(verdict.reason).toContain("on a clean copy it passes `npm test` and `npm run lint`");
		// The test written from the request ran on the base, then a2's checks and that test on a2.
		expect(machine.requests).toHaveLength(3);
		const stopped: FinishedAttempt = {
			...(await attempt(arm("a1", "relay"), { "src/expiry.js": `${BUGGY}// half way\n` })),
			ending: "superseded",
			error: "it was stopped before it finished: another attempt, a2, was proven first",
		};
		const pick = await session.pick([stopped, a2]);
		expect(pick.picked).toBe("a2");
		expect(pick.checks.a1).toEqual([]);
		expect(pick.reason).toContain("a1 was stopped before it finished: another attempt, a2, was proven first.");
		// Only the run with the verifier's test laid into a2's change came after: a2 was not checked again.
		expect(machine.requests).toHaveLength(4);
		expect(machine.requests.at(-1)?.task.id).toContain("a2-with-tests");
		expect(pick.costUsd).toBeCloseTo(calls.length * CALL_USD, 6);
		expect(session.spentUsd).toBeCloseTo(pick.costUsd, 9);
	});

	it("gives the same verdicts as checking every attempt at the end, a test-first arm's later test included", async () => {
		const machine = new FakeMachine(repo);
		const a1 = await attempt(arm("a1", "relay"), { "src/expiry.js": `${BUGGY}// looked at it\n` });
		const a2 = await attempt(arm("a2", "claude-code", "reproduce-first"), {
			"src/expiry.js": FIXED,
			"test/arm.test.js": 'import { expired } from "../src/expiry.js";\nif (!expired(10, 70)) process.exit(1);\n',
		});
		const session = verifier(machine).start?.(task(), PROFILE, { armsHeldUsd: () => 0 });
		if (!session) throw new Error("the verifier checks attempts as they end");
		expect((await session.check(a1)).proven).toBe(false);
		expect((await session.check(a2)).proven).toBe(true);
		const pick = await session.pick([a1, a2]);
		expect(pick.picked).toBe("a2");
		// a1 was run against a2's own test at the pick, which came after a1 was checked.
		const outcome = (id: string) => (pick.checks[id] ?? []).map((check) => [check.kind, check.name, check.passed]);
		expect(outcome("a1")).toEqual([
			["reproduce", "the test written from the request", false],
			["reproduce", "the test a2 wrote first", false],
			["project", "`npm test`", true],
			["project", "`npm run lint`", true],
			["integrity", "Test integrity", true],
			["requirement", "`expired(0, 60)` is true", false],
			["requirement", "`expired(at, now)` keeps its signature", true],
			// D-115 (17 Nov 2026): the request check, asked once of every attempt.
			["request", "Request check", true],
			["review", "review", false],
		]);
		// As many clean copies as checking both at the end takes: nothing ran twice.
		expect(machine.requests).toHaveLength(9);
		expect(new Set(machine.requests.map((request) => request.task.id)).size).toBe(9);
		expect(pick.reproducingTests?.map((test) => test.by)).toEqual(["verifier", "a2"]);
	});

	it("holds back what the arms still working may spend, and checks an attempt at the pick when that leaves no room", async () => {
		const machine = new FakeMachine(repo);
		const a2 = await attempt(arm("a2", "relay"), { "src/expiry.js": FIXED }, { costUsd: 0.5 });
		let held = 9.5;
		const session = verifier(machine).start?.(task(), PROFILE, { armsHeldUsd: () => held });
		if (!session) throw new Error("the verifier checks attempts as they end");
		// $10 less a2's $0.50 less the $9.50 a running arm may yet spend: nothing to check with yet.
		const verdict = await session.check(a2);
		expect(verdict).toEqual({ armId: "a2", proven: false, reason: "a2 is checked once every arm has ended" });
		expect(calls).toHaveLength(0);
		expect(machine.requests).toHaveLength(0);
		held = 0;
		const pick = await session.pick([a2]);
		expect(pick.picked).toBe("a2");
		expect(machine.requests.length).toBeGreaterThan(0);
	});
});

describe("the proof on the pull request (D-99)", () => {
	const attempts: FinishedAttempt[] = [
		{
			arm: {
				id: "a1",
				harness: "relay",
				model: "anthropic/claude-sonnet-5-5",
				strategy: "direct",
				budgetUsd: 2,
				where: "local",
			},
			worktree: "/w/a1",
			baseCommit: "b",
			diff: "diff --git a/x b/x\n",
			steps: [],
			costUsd: 0.42,
			durationMs: 6 * 60_000,
			ending: "finished",
		},
		{
			arm: {
				id: "a2",
				harness: "claude-code",
				model: "default",
				strategy: "reproduce-first",
				budgetUsd: 2,
				where: "e2b",
			},
			worktree: "/w/a2",
			baseCommit: "b",
			diff: "diff --git a/x b/x\n",
			steps: [],
			costUsd: 1.1,
			durationMs: 45_000,
			ending: "stopped-at-budget",
			sandboxUsd: 0.05,
		},
	];
	const pick: PickResult = {
		picked: "a2",
		checks: {
			a1: [
				{
					name: "the test written from the request",
					kind: "reproduce",
					passed: false,
					detail: "`node t.js` exited 1:\nError",
				},
				{ name: "`npm test`", kind: "project", passed: true, detail: "passed in a clean checkout of commit abc" },
				{ name: "a | b", kind: "requirement", passed: null, detail: "unsure: not shown" },
				{ name: "review", kind: "review", passed: false, detail: "would not merge: the bug stays." },
			],
			a2: [
				{ name: "the test written from the request", kind: "reproduce", passed: true, detail: "passed" },
				{ name: "`npm test`", kind: "project", passed: true, detail: "passed" },
				{ name: "a | b", kind: "requirement", passed: true, detail: "met: x" },
				{ name: "review", kind: "review", passed: true, detail: "would merge: no problem found" },
			],
		},
		repaired: false,
		reason: "a2 (Claude Code) is picked: it passes everything.",
		costUsd: 0.18,
		reproducingTests: [
			{
				by: "verifier",
				files: [{ path: "test/repro.test.js", content: "assert(expired(0, 60)); // ``` fence\n" }],
				command: "node test/repro.test.js",
				baseOutput: "Error: expected true",
			},
		],
	};

	it("says which arm won and why, the reproducing test, every check on a clean copy, and the cost and time", () => {
		const proof = renderProof(pick, attempts);

		expect(
			proof.startsWith(
				"## Proof\n\n**Proven L1 of 3**: Relay ran every check itself on a clean copy of the change. L2 when your CI passes on this pull request; L3 is your approval.\n\na2 (Claude Code) is picked: it passes everything.\n",
			),
		).toBe(true);
		expect(proof).toContain("| Check | a1 Relay | a2 Claude Code (picked) |");
		expect(proof).toContain("| The test written from the request | failed | passed |");
		expect(proof).toContain("| `npm test` | passed | passed |");
		expect(proof).toContain('| Requirement: "a \\| b" | unsure | met |');
		expect(proof).toContain("| Review, not told which harness made it | would not merge | would merge |");
		expect(proof).toContain(
			"Written from the request alone, before any attempt was read: `test/repro.test.js`, run with `node test/repro.test.js`. It fails on the base commit:\n\n```\nError: expected true\n```",
		);
		expect(proof).toContain("````\nassert(expired(0, 60)); // ``` fence\n````");
		expect(proof).toContain("| Attempt | Harness | Model | How it worked | Where | Ended | Cost | Time |");
		expect(proof).toContain(
			"| a1 | Relay | Sonnet 5.5 | straight to the change | this machine | finished | $0.42 | 6 min |",
		);
		expect(proof).toContain(
			"| a2 (picked) | Claude Code | its own default | test first | E2B | stopped at its budget | $1.10, $0.05 of it E2B | 45 s |",
		);
		expect(proof).toContain("The attempts cost $1.52; checking them cost $0.18.");
		expect(proof).toContain(
			"- a1, The test written from the request: `node t.js` exited 1:\n\n  ```\n  Error\n  ```\n",
		);
	});

	it("says when nothing was checked", () => {
		const none = renderProof(
			{ picked: null, checks: { a1: [] }, repaired: false, reason: "No attempt.", costUsd: 0 },
			[attempts[0] as FinishedAttempt],
		);
		expect(none).toContain("No attempt changed anything, so nothing was checked.");
		expect(none).not.toContain("What each check saw");
	});

	it("tells a repaired arm what failed, in plain words", () => {
		const text = repairSendBackText(pick.checks.a1?.filter((check) => check.passed === false) ?? []);
		expect(text).toContain("- the test written from the request failed: `node t.js` exited 1:\n  Error");
		expect(text).toContain("- A reviewer would not merge it as it is: would not merge: the bug stays.");
		expect(text).toContain("A test written from the request is not yours to change");
	});
});
