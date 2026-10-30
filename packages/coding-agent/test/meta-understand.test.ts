/**
 * D-100: Understand, against fixture repositories in temp folders, a fake clean machine and fake model replies. Covered:
 * the switch and the stand-in, the kind and difficulty rules (with routing's profile reused), each detector the recipe
 * reads, the setup fingerprint, the try-and-repair loop and the guard on a repair, the reuse rule (an unchanged
 * lockfile reused, a changed one made again), Understand end to end with the task's budget, and `relay queue runnable`.
 * Nothing here reaches E2B or a model provider.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { QueueStore, type TaskProfile as RouteProfile } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMAND_SPECS, QUEUE_RUNNABLE_SPECS } from "../src/cli/command-registry.js";
import { runQueueCommand } from "../src/cli/queue-command.js";
import { describeRecord, runQueueRunnable } from "../src/cli/queue-runnable.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import type { MetaTask } from "../src/core/meta/types.js";
import {
	type CleanMachines,
	type MachineRun,
	type MachineTry,
	setupCommandsOf,
	systemPackagesCommand,
} from "../src/core/meta/understand/machines.js";
import {
	buildRepairRequest,
	type ClassifyAnswer,
	type ClassifyRequest,
	checkClassifyAnswer,
	checkRepairAnswer,
	fastTierModel,
	type ModelReply,
	type RepairAnswer,
	type RepairRequest,
	type UnderstandModel,
} from "../src/core/meta/understand/model.js";
import {
	blueprintRecipe,
	changedSetupFiles,
	detectedRecipe,
	isSetupFile,
	type Recipe,
	setupFingerprint,
} from "../src/core/meta/understand/recipe.js";
import {
	difficultyByRules,
	kindByRules,
	namedPaths,
	namedSymbols,
	type RepoFacts,
} from "../src/core/meta/understand/rules.js";
import {
	acceptRepair,
	makeSnapshot,
	REPAIR_RESERVE_USD,
	RunnableSnapshots,
	readSnapshotRecord,
	recordPath,
	SNAPSHOT_RECIPE,
	writeSnapshotRecord,
} from "../src/core/meta/understand/snapshot.js";
import { UNDERSTAND_ENV, understandEnabled } from "../src/core/meta/understand/switch.js";
import {
	createUnderstand,
	queueDirOf,
	sandboxRepoKeyOf,
	understandFor,
	understandStandIn,
} from "../src/core/meta/understand/understand.js";

const dirs: string[] = [];
function scratch(prefix: string): string {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function write(dir: string, files: Record<string, string>): void {
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(dir, path)), { recursive: true });
		writeFileSync(join(dir, path), content);
	}
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

/** A repository on `main` with these files committed. */
function makeRepo(files: Record<string, string>): {
	repo: string;
	head: () => string;
	commit: (more: Record<string, string>) => string;
} {
	const repo = join(scratch("understand-repo-"), "shop");
	mkdirSync(repo, { recursive: true });
	git(repo, "init", "-q", "-b", "main");
	git(repo, "config", "user.name", "Test");
	git(repo, "config", "user.email", "test@example.com");
	git(repo, "config", "commit.gpgsign", "false");
	const commit = (more: Record<string, string>) => {
		write(repo, more);
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "--allow-empty", "-m", "change");
		return git(repo, "rev-parse", "HEAD");
	};
	commit(files);
	return { repo, head: () => git(repo, "rev-parse", "HEAD"), commit };
}

/** Files of a small Node project whose lockfile says npm. */
const NODE_FILES = {
	"package.json": JSON.stringify({ scripts: { test: "vitest run", lint: "biome check ." } }),
	"package-lock.json": "{}\n",
	"src/index.ts": "export const one = 1;\n",
};

function run(command: string, exit: number, output = ""): MachineRun {
	return { command, exitCode: exit, timedOut: false, durationMs: 10, output };
}

/**
 * A clean machine that runs nothing: `decide` says how each command ends, given the recipe, so a test can make a check
 * pass only once a repair installed a system package.
 */
class FakeMachines implements CleanMachines {
	readonly tries: { commit: string; recipe: Recipe }[] = [];
	readonly kept = new Set<string>();

	constructor(
		private readonly decide: (command: string, recipe: Recipe) => { exit: number; output?: string } = () => ({
			exit: 0,
		}),
		private readonly options: { trouble?: string; costUsd?: number } = {},
	) {}

	async tryRecipe(input: { commit: string; recipe: Recipe }): Promise<MachineTry> {
		this.tries.push(input);
		const costUsd = this.options.costUsd ?? 0.01;
		if (this.options.trouble) return { state: "trouble", why: this.options.trouble, costUsd };
		for (const command of setupCommandsOf(input.recipe)) {
			const ended = this.decide(command, input.recipe);
			if (ended.exit !== 0) {
				return { state: "tried", setupFailed: run(command, ended.exit, ended.output), checks: [], costUsd };
			}
		}
		const checks = input.recipe.checks.map((command) => {
			const ended = this.decide(command, input.recipe);
			return run(command, ended.exit, ended.output);
		});
		const snapshotId = `snap-${this.tries.length}:default`;
		this.kept.add(snapshotId);
		return { state: "tried", checks, snapshotId, costUsd };
	}

	hasSnapshot(snapshotId: string): boolean {
		return this.kept.has(snapshotId);
	}
}

/** A model that answers with these replies, in order, and remembers what it was asked. */
function fakeModel(replies: { classify?: ModelReply<ClassifyAnswer>[]; repair?: ModelReply<RepairAnswer>[] } = {}) {
	const asked = { classify: [] as ClassifyRequest[], repair: [] as RepairRequest[] };
	const model: UnderstandModel = {
		classify: async (request) => {
			asked.classify.push(request);
			return replies.classify?.shift() ?? { error: "no reply", costUsd: 0 };
		},
		repair: async (request) => {
			asked.repair.push(request);
			return replies.repair?.shift() ?? { error: "no reply", costUsd: 0 };
		},
	};
	return { model, asked };
}

function repairReply(answer: Partial<RepairAnswer>, costUsd = 0.003): ModelReply<RepairAnswer> {
	return {
		value: { fix: true, systemPackages: [], setup: [], checks: [], because: "", ...answer },
		costUsd,
		model: "faux/light",
	};
}

function facts(files: Record<string, number>, mentions: Record<string, string[]> = {}): RepoFacts {
	return {
		files: async () => new Map(Object.entries(files)),
		mentioning: async (word, limit) => (mentions[word] ?? []).slice(0, limit),
	};
}

function recipe(overrides: Partial<Recipe> = {}): Recipe {
	return {
		systemPackages: [],
		setup: ["npm ci"],
		checks: ["npm test", "npm run lint"],
		from: "detected",
		read: "npm (package-lock.json), vitest",
		secrets: [],
		...overrides,
	};
}

const profile = (size: RouteProfile["size"], risk: RouteProfile["risk"], kind: RouteProfile["kind"] = "code") =>
	({ size, risk, kind, crossFile: false, singleLanguage: true, testsExist: true }) as RouteProfile;

describe("the switch (D-100)", () => {
	it("is on by default with the meta-harness, off with RELAY_META=0 unless RELAY_META_UNDERSTAND turns it on, with the usual yes and no words", () => {
		// Decision 10 (30 Oct 2026): the meta-harness is on unless RELAY_META=0, and Understand with it.
		expect(understandEnabled({})).toBe(true);
		expect(understandEnabled({ RELAY_META: "0" })).toBe(false);
		for (const on of ["1", "true", "yes", "on", " ON "])
			expect(understandEnabled({ RELAY_META: "0", [UNDERSTAND_ENV]: on })).toBe(true);
		for (const off of ["0", "false", "no", "off"]) {
			expect(understandEnabled({ [UNDERSTAND_ENV]: off })).toBe(false);
		}
		// A word that is neither yes nor no leaves it to the one switch.
		expect(understandEnabled({ [UNDERSTAND_ENV]: "maybe" })).toBe(true);
		expect(understandEnabled({ RELAY_META: "0", [UNDERSTAND_ENV]: "maybe" })).toBe(false);
	});

	it("gives the stand-in when off, which reads nothing, starts nothing and writes nothing", async () => {
		const agentDir = join(scratch("understand-off-"), "agent");
		let asked = false;
		const understand = understandFor({
			agentDir,
			env: { [UNDERSTAND_ENV]: "0" },
			services: async () => {
				asked = true;
				throw new Error("not used");
			},
		});
		expect(understand).toBe(understandStandIn);
		const profile = await understand({
			id: "t0001",
			repoDir: "/nowhere",
			projectKey: "local/nowhere",
			request: "Fix the crash",
			baseCommit: "0".repeat(40),
			budgetUsd: 5,
		});
		expect(profile).toMatchObject({
			kind: "other",
			difficulty: "medium",
			runnable: { ok: false, checks: [] },
			costUsd: 0,
		});
		expect(profile.reason).toContain("Understand is off (RELAY_META_UNDERSTAND)");
		expect(asked).toBe(false);
		expect(existsSync(agentDir)).toBe(false);
	});

	it("has no `relay queue runnable` while off", async () => {
		// On by default (decision 10): the registry this file imported, with RELAY_META unset, has it.
		expect(COMMAND_SPECS.some((spec) => spec.path.join(" ") === "queue runnable")).toBe(true);
		const before = process.env.RELAY_META;
		const beforeUnderstand = process.env[UNDERSTAND_ENV];
		process.env.RELAY_META = "0";
		delete process.env[UNDERSTAND_ENV];
		try {
			vi.resetModules();
			const registry = await import("../src/cli/command-registry.js");
			expect(registry.COMMAND_SPECS.some((spec) => spec.path.join(" ") === "queue runnable")).toBe(false);
			await expect(runQueueCommand(["runnable"], scratch("understand-cwd-"))).rejects.toThrow(
				"Unknown queue command: runnable",
			);
		} finally {
			if (before === undefined) delete process.env.RELAY_META;
			else process.env.RELAY_META = before;
			if (beforeUnderstand !== undefined) process.env[UNDERSTAND_ENV] = beforeUnderstand;
			vi.resetModules();
		}
	});
});

describe("kind by the rules (D-100)", () => {
	const cases: [string, string, boolean][] = [
		["Fix the crash when saving an empty file", "bug", true],
		["fix(parser): handle empty input", "bug", true],
		["#42: Fix the login redirect", "bug", true],
		["## Add tests for the exporter", "test", true],
		["The export button does nothing when clicked", "bug", true],
		["Add tests for the CSV parser", "test", true],
		["Add a --json flag to queue list", "feature", true],
		["Implement support for webhooks", "feature", true],
		["Refactor the queue router into smaller modules", "refactor", true],
		["Remove unused helpers in utils", "refactor", true],
		["Update the README with the install steps", "docs", true],
		["[docs] typo in the install guide", "docs", true],
		["Bump vitest to 3.2", "chore", true],
		["Please update the dependencies to their latest minor versions", "chore", true],
		["Make the dashboard nicer", "other", false],
		["Add a fix for the crash", "feature", false],
	];
	for (const [request, kind, sure] of cases) {
		it(`reads "${request}" as ${kind}${sure ? "" : ", not sure"}`, () => {
			const guess = kindByRules(request);
			expect(guess.value).toBe(kind);
			expect(guess.sure).toBe(sure);
			expect(guess.why.length).toBeGreaterThan(0);
		});
	}

	it("takes what routing already knows rather than guessing again", () => {
		expect(kindByRules("Make the dashboard nicer", { profile: profile("S", "low", "tests") })).toEqual({
			value: "test",
			sure: true,
			why: "the planner profiled it as writing tests",
		});
		expect(kindByRules("Find out why it is slow", { profile: profile("S", "low", "research") }).value).toBe("other");
		expect(kindByRules("Make the dashboard nicer", { fixesCheck: "npm test" })).toMatchObject({
			value: "bug",
			sure: true,
			why: "it was made to make a failing check pass (`npm test`)",
		});
		// The planner says it changes behaviour, so it is not a docs-only change, whatever its words say.
		expect(kindByRules("Update the README", { profile: profile("S", "low", "code") }).value).not.toBe("docs");
	});
});

describe("difficulty by the rules (D-100)", () => {
	it("takes the planner's size and risk when routing profiled the task", async () => {
		expect(await difficultyByRules("anything", "bug", undefined, { profile: profile("S", "low") })).toMatchObject({
			value: "easy",
			sure: true,
			why: "the planner sized it S with low risk",
		});
		expect((await difficultyByRules("anything", "bug", undefined, { profile: profile("M", "high") })).value).toBe(
			"hard",
		);
		expect((await difficultyByRules("anything", "bug", undefined, { profile: profile("L", "low") })).value).toBe(
			"hard",
		);
	});

	it("reads one small named file as easy, and is sure", async () => {
		const guess = await difficultyByRules(
			"Fix the off-by-one in src/parser.ts",
			"bug",
			facts({ "src/parser.ts": 3_000, "src/other.ts": 50_000 }),
		);
		expect(guess).toMatchObject({ value: "easy", sure: true });
		expect(guess.why).toContain("it names one file, src/parser.ts (3 KB)");
		const readme = await difficultyByRules("Fix a typo in the README", "docs", facts({ "README.md": 2_000 }));
		expect(readme).toMatchObject({ value: "easy", sure: true });
	});

	it("reads a name many files mention, and words of a large change, as hard", async () => {
		const many = Array.from({ length: 14 }, (_, index) => `src/part${index}.ts`);
		const guess = await difficultyByRules(
			"Rename `QueueRouter` across the codebase",
			"refactor",
			facts(Object.fromEntries(many.map((path) => [path, 1_000])), { QueueRouter: many }),
		);
		expect(guess).toMatchObject({ value: "hard", sure: true });
		expect(guess.why).toContain("it touches about 14 files");
		expect(guess.why).toContain('"across the codebase"');
		expect(guess.area?.symbols).toEqual([{ name: "QueueRouter", files: 14 }]);
	});

	it("is not sure when the request names nothing the repository has", async () => {
		expect(await difficultyByRules("Make it better", "other", facts({}))).toMatchObject({
			value: "medium",
			sure: false,
		});
		const api = await difficultyByRules("Add rate limiting to the public API", "feature", facts({ "src/a.ts": 10 }));
		expect(api).toMatchObject({ value: "hard", sure: false });
		expect(api.why).toContain("it names nothing the repository has");
	});

	it("counts numbered parts and a long request", async () => {
		const parts = ["1. Add the table", "2. Add the API", "3. Add the page", "4. Add the docs"].join("\n");
		expect((await difficultyByRules(parts, "feature", facts({}))).value).toBe("hard");
	});

	it("finds paths, file names, folders and code names in a request", () => {
		expect(
			namedPaths("Change src/queue/router.ts and `adapter.ts`, see docs/ and the Makefile, not https://x.dev/a/"),
		).toEqual(expect.arrayContaining(["src/queue/router.ts", "adapter.ts", "docs/", "Makefile"]));
		expect(namedPaths("see https://example.com/a/b/")).toEqual([]);
		expect(namedSymbols("Call `loadRouting()` from QueueRouter and set max_depth in parseArgs()")).toEqual(
			expect.arrayContaining(["loadRouting", "QueueRouter", "max_depth", "parseArgs"]),
		);
	});
});

describe("the recipe: each detector, and the blueprint (D-100)", () => {
	const detectors: [string, Record<string, string>, string[], string[]][] = [
		[
			"npm",
			{
				"package.json": JSON.stringify({ scripts: { test: "vitest run", lint: "biome check .", build: "tsc" } }),
				"package-lock.json": "{}",
			},
			["npm ci"],
			["npm run lint", "npm run build"],
		],
		[
			"pnpm",
			{
				"package.json": JSON.stringify({ scripts: { test: "vitest run", typecheck: "tsc --noEmit" } }),
				"pnpm-lock.yaml": "lockfileVersion: '9.0'\n",
			},
			["pnpm install --frozen-lockfile"],
			["pnpm run typecheck"],
		],
		[
			"yarn",
			{ "package.json": JSON.stringify({ scripts: { test: "jest" } }), "yarn.lock": "" },
			["yarn install --frozen-lockfile"],
			["yarn run test"],
		],
		[
			"uv",
			{
				"pyproject.toml": "[project]\nname='x'\nversion='0.1.0'\n[tool.pytest.ini_options]\n[tool.ruff]\n",
				"uv.lock": "version = 1\n",
			},
			["uv sync"],
			["uv run ruff check ."],
		],
		[
			"poetry",
			{
				"pyproject.toml": "[tool.poetry]\nname='x'\n[tool.poetry.group.dev.dependencies]\npytest='*'\n",
				"poetry.lock": "",
			},
			["poetry install"],
			[],
		],
		[
			"requirements",
			{
				"requirements.txt": "flask\n",
				"requirements-dev.txt": "pytest\n",
				"tests/test_app.py": "def test_x():\n    assert True\n",
			},
			["python -m pip install -r requirements.txt -r requirements-dev.txt"],
			[],
		],
		[
			"Makefile",
			{ Makefile: "install:\n\tnpm ci\ntest:\n\t./run-tests\nlint:\n\t./lint\n" },
			["make install"],
			["make test", "make lint"],
		],
		[
			"Cargo",
			{ "Cargo.toml": "[package]\nname='x'\nversion='0.1.0'\n", "Cargo.lock": "" },
			["cargo fetch"],
			["cargo test", "cargo build"],
		],
		[
			"go.mod",
			{ "go.mod": "module example.com/x\n\ngo 1.22\n", "go.sum": "" },
			["go mod download"],
			["go test ./...", "go vet ./..."],
		],
		[
			"Gemfile",
			{ Gemfile: "source 'https://rubygems.org'\ngem 'rspec'\n", "Gemfile.lock": "" },
			["bundle install"],
			["bundle exec rspec"],
		],
	];
	for (const [name, files, setup, checks] of detectors) {
		it(`reads how to set up and check a ${name} project`, async () => {
			const dir = scratch(`understand-${name}-`);
			write(dir, files);
			const found = await detectedRecipe(dir);
			expect(found.from).toBe("detected");
			expect(found.setup).toEqual(setup);
			expect(found.checks.length).toBeGreaterThan(0);
			expect(found.checks).toEqual(expect.arrayContaining(checks));
			expect(found.systemPackages).toEqual([]);
		});
	}

	it("finds no checks in a repository whose files name none", async () => {
		const dir = scratch("understand-empty-");
		write(dir, { "README.md": "hello\n" });
		expect(await detectedRecipe(dir)).toMatchObject({ setup: [], checks: [], read: "nothing recognised" });
	});

	it("takes the blueprint as the queue reads it: initialize and maintenance set up, test, lint and build check", async () => {
		const dir = scratch("understand-blueprint-");
		write(dir, {
			".relay/blueprint.yaml": [
				"version: 1",
				"working_directory: app",
				"initialize:",
				"  - npm ci",
				"maintenance:",
				"  - npm run codegen",
				"test:",
				"  - npm test",
				"lint:",
				"  - npm run lint",
				"build:",
				"  - npm run build",
				"secrets:",
				"  - STRIPE_KEY",
				"",
			].join("\n"),
		});
		const { recipe: found } = await blueprintRecipe(dir);
		expect(found).toMatchObject({
			from: "blueprint",
			read: ".relay/blueprint.yaml",
			setup: ["npm ci", "npm run codegen"],
			checks: ["npm test", "npm run lint", "npm run build"],
			workingDirectory: "app",
			secrets: ["STRIPE_KEY"],
		});
		const broken = scratch("understand-broken-");
		write(broken, { ".relay/blueprint.yaml": "initialize: [unclosed\n" });
		expect((await blueprintRecipe(broken)).note).toContain("does not load");
		expect(await blueprintRecipe(scratch("understand-none-"))).toEqual({});
	});

	it("fingerprints the lockfiles, manifests, CI and blueprint at a commit, and nothing else", async () => {
		const { repo, head, commit } = makeRepo({
			...NODE_FILES,
			"requirements-dev.txt": "pytest\n",
			".github/workflows/ci.yml": "on: push\n",
			"app/package.json": "{}\n",
		});
		const first = await setupFingerprint(repo, head(), "app");
		expect(Object.keys(first)).toEqual([
			".github/workflows",
			"app/package.json",
			"package-lock.json",
			"package.json",
			"requirements-dev.txt",
		]);
		const sameSetup = await setupFingerprint(repo, commit({ "src/index.ts": "export const one = 2;\n" }), "app");
		expect(changedSetupFiles(first, sameSetup)).toEqual([]);
		const newLock = await setupFingerprint(repo, commit({ "package-lock.json": '{"lockfileVersion":3}\n' }), "app");
		expect(changedSetupFiles(first, newLock)).toEqual(["package-lock.json"]);
		// The blueprint is the main checkout's, committed or not, as `relay queue run` reads it.
		write(repo, { ".relay/blueprint.yaml": "test:\n  - npm test\n" });
		expect(changedSetupFiles(newLock, await setupFingerprint(repo, head(), "app"))).toEqual([
			".relay/blueprint.yaml",
		]);
	});
});

describe("the try and the one repair (D-100)", () => {
	const input = (over: Partial<Recipe> = {}) => ({
		commit: "c".repeat(40),
		recipe: recipe(over),
		files: { "package-lock.json": "abc" },
		contextDir: scratch("understand-context-"),
	});

	it("keeps a recipe that passes as it is, without asking the model", async () => {
		const machines = new FakeMachines();
		const { model, asked } = fakeModel();
		const made = await makeSnapshot(input(), { machines, model, budgetLeftUsd: 5, now: () => Date.UTC(2026, 9, 24) });
		expect("record" in made).toBe(true);
		if (!("record" in made)) return;
		expect(made.record).toMatchObject({
			ok: true,
			setup: ["npm ci"],
			checks: ["npm test", "npm run lint"],
			leftOut: [],
			snapshotId: "snap-1:default",
			repaired: false,
			at: "2026-10-24T00:00:00.000Z",
			recipe: SNAPSHOT_RECIPE,
			files: { "package-lock.json": "abc" },
		});
		expect(made.record.tries).toHaveLength(1);
		expect(machines.tries).toHaveLength(1);
		expect(asked.repair).toHaveLength(0);
	});

	it("repairs a setup that fails with a system package, tries once more, and keeps the repair", async () => {
		const machines = new FakeMachines((command, tried) =>
			command === "npm ci" && !tried.systemPackages.includes("libpq-dev")
				? { exit: 1, output: "gyp ERR! pg_config: not found\n" }
				: { exit: 0 },
		);
		const { model, asked } = fakeModel({
			repair: [
				repairReply({
					systemPackages: ["libpq-dev"],
					setup: ["npm ci"],
					checks: ["npm test", "npm run lint"],
					because: "pg needs libpq",
				}),
			],
		});
		const logs: string[] = [];
		const made = await makeSnapshot(input(), { machines, model, budgetLeftUsd: 5, log: (line) => logs.push(line) });
		if (!("record" in made)) throw new Error("expected a record");
		expect(made.record).toMatchObject({
			ok: true,
			systemPackages: ["libpq-dev"],
			checks: ["npm test", "npm run lint"],
			repaired: true,
			snapshotId: "snap-2:default",
		});
		expect(made.record.tries.map((each) => each.setupFailed?.command ?? "passed")).toEqual(["npm ci", "passed"]);
		expect(made.record.tries[1]?.repair).toBe("pg needs libpq");
		expect(made.record.costUsd).toBeCloseTo(0.01 + 0.003 + 0.01, 6);
		expect(asked.repair).toHaveLength(1);
		expect(asked.repair[0]).toMatchObject({
			failed: { stage: "setup", run: { command: "npm ci", exitCode: 1 } },
			passed: [],
		});
		expect(machines.tries[1]?.recipe.systemPackages).toEqual(["libpq-dev"]);
		expect(setupCommandsOf(machines.tries[1]!.recipe)[0]).toBe(systemPackagesCommand(["libpq-dev"]));
		expect(logs.join("\n")).toContain("`npm ci` failed in the clean machine (exit 1)");
	});

	it("leaves out a check the code itself fails, when the model sees nothing to repair", async () => {
		const machines = new FakeMachines((command) =>
			command === "npm test" ? { exit: 1, output: "1 failed" } : { exit: 0 },
		);
		const { model } = fakeModel({
			repair: [
				{
					value: { fix: false, systemPackages: [], setup: [], checks: [], because: "a test fails" },
					costUsd: 0.002,
				},
			],
		});
		const made = await makeSnapshot(input(), { machines, model, budgetLeftUsd: 5 });
		if (!("record" in made)) throw new Error("expected a record");
		expect(made.record).toMatchObject({
			ok: true,
			checks: ["npm run lint"],
			leftOut: [{ command: "npm test", why: "exit 1 in a clean machine" }],
			repaired: false,
		});
		expect(machines.tries).toHaveLength(1);
		expect(made.record.tries[0]?.checkRuns[0]).toMatchObject({
			command: "npm test",
			passed: false,
			output: "1 failed",
		});
	});

	it("keeps the first try when the repair does no better", async () => {
		const machines = new FakeMachines((command) => (command.startsWith("npm test") ? { exit: 1 } : { exit: 0 }));
		const { model } = fakeModel({
			repair: [
				repairReply({ setup: ["npm ci"], checks: ["npm test -- --runInBand", "npm run lint"], because: "serial" }),
			],
		});
		const made = await makeSnapshot(input(), { machines, model, budgetLeftUsd: 5 });
		if (!("record" in made)) throw new Error("expected a record");
		expect(machines.tries).toHaveLength(2);
		expect(made.record).toMatchObject({ repaired: false, checks: ["npm run lint"], snapshotId: "snap-1:default" });
		expect(made.record.tries).toHaveLength(2);
	});

	it("says why it is not runnable when the setup fails and nothing repairs it", async () => {
		const machines = new FakeMachines((command) => (command === "npm ci" ? { exit: 1 } : { exit: 0 }));
		const made = await makeSnapshot(input(), { machines, budgetLeftUsd: 5 });
		if (!("record" in made)) throw new Error("expected a record");
		expect(made.record).toMatchObject({
			ok: false,
			why: "its setup failed in a clean machine: `npm ci` ended with exit 1",
			checks: [],
		});
		expect(made.record.snapshotId).toBeUndefined();
	});

	it("says none of the checks pass when every one fails", async () => {
		const machines = new FakeMachines((command) => (command === "npm ci" ? { exit: 0 } : { exit: 2 }));
		const made = await makeSnapshot(input(), { machines, budgetLeftUsd: 5 });
		if (!("record" in made)) throw new Error("expected a record");
		expect(made.record.ok).toBe(false);
		expect(made.record.why).toBe(
			"none of its checks pass in a clean machine: `npm test` ended with exit 2; `npm run lint` ended with exit 2",
		);
	});

	it("starts no machine for a recipe with no checks", async () => {
		const machines = new FakeMachines();
		const made = await makeSnapshot(input({ checks: [] }), { machines, budgetLeftUsd: 5 });
		if (!("record" in made)) throw new Error("expected a record");
		expect(made.record).toMatchObject({ ok: false, tries: [], costUsd: 0 });
		expect(made.record.why).toBe(
			"the repository's files name no test, lint or build command, so there is nothing to check",
		);
		expect(machines.tries).toHaveLength(0);
	});

	it("tells trouble with the machine apart, and keeps nothing of it", async () => {
		const made = await makeSnapshot(input(), {
			machines: new FakeMachines(undefined, { trouble: "E2B could not start a clean machine: HTTP 503" }),
			budgetLeftUsd: 5,
		});
		expect(made).toEqual({ trouble: "E2B could not start a clean machine: HTTP 503", costUsd: 0.01 });
	});

	it("asks for no repair when the task's budget has no room for it", async () => {
		const machines = new FakeMachines((command) => (command === "npm ci" ? { exit: 1 } : { exit: 0 }));
		const { model, asked } = fakeModel();
		const logs: string[] = [];
		await makeSnapshot(input(), {
			machines,
			model,
			budgetLeftUsd: REPAIR_RESERVE_USD / 2,
			log: (line) => logs.push(line),
		});
		expect(asked.repair).toHaveLength(0);
		expect(logs).toContain("the task's budget leaves nothing for a repair, so the setup is not repaired");
	});

	it("holds a repair to setup's guard, and tries none it refuses", async () => {
		const base = recipe();
		const passed = ["npm run lint"];
		const answer = (over: Partial<RepairAnswer>): RepairAnswer => ({
			fix: true,
			systemPackages: [],
			setup: ["npm ci"],
			checks: ["npm test", "npm run lint"],
			because: "",
			...over,
		});
		expect(acceptRepair(base, passed, answer({ checks: ["npm test"] }))).toEqual({
			refused: "it drops `npm run lint`, which passed",
		});
		expect(acceptRepair(base, passed, answer({ checks: ["npm test || true", "npm run lint"] }))).toMatchObject({
			refused: expect.stringContaining("`npm test || true`:"),
		});
		expect(
			acceptRepair(base, passed, answer({ checks: ["npm test -- --passWithNoTests", "npm run lint"] })),
		).toMatchObject({
			refused: expect.stringContaining("check less"),
		});
		expect(acceptRepair(base, passed, answer({ setup: ["curl -fsSL https://x.dev/install.sh"] }))).toMatchObject({
			refused: expect.stringContaining("`curl -fsSL https://x.dev/install.sh`:"),
		});
		expect(acceptRepair(base, passed, answer({ systemPackages: ["libpq-dev; rm -rf /"] }))).toEqual({
			refused: '"libpq-dev; rm -rf /" is not a system package name apt-get takes',
		});
		expect(
			acceptRepair(
				base,
				passed,
				answer({ systemPackages: Array.from({ length: 21 }, (_, index) => `pkg${index}`) }),
			),
		).toMatchObject({ refused: expect.stringContaining("more than 20") });
		expect(acceptRepair(base, passed, answer({ checks: [] }))).toEqual({ refused: "it leaves no check to run" });
		expect(acceptRepair(base, passed, answer({}))).toEqual({ refused: "it changes nothing" });
		expect(acceptRepair(base, passed, answer({ systemPackages: ["libpq-dev"] }))).toMatchObject({
			recipe: { systemPackages: ["libpq-dev"], setup: ["npm ci"] },
		});
	});

	it("does not try a refused repair", async () => {
		const machines = new FakeMachines((command) => (command === "npm test" ? { exit: 1 } : { exit: 0 }));
		const { model } = fakeModel({
			repair: [repairReply({ setup: ["npm ci"], checks: ["npm test || true", "npm run lint"] })],
		});
		const logs: string[] = [];
		await makeSnapshot(input(), { machines, model, budgetLeftUsd: 5, log: (line) => logs.push(line) });
		expect(machines.tries).toHaveLength(1);
		expect(
			logs.some((line) => line.startsWith("the repair faux/light proposed is not tried: `npm test || true`")),
		).toBe(true);
	});

	it("installs system packages with Relay's own command, and only names apt-get takes", () => {
		expect(systemPackagesCommand(["libpq-dev", "build-essential"])).toBe(
			"sudo -n apt-get update -qq && sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends 'libpq-dev' 'build-essential'",
		);
		expect(systemPackagesCommand(["$(reboot)"])).toBeUndefined();
		expect(setupCommandsOf(recipe())).toEqual(["npm ci"]);
	});
});

describe("the reuse rule (D-100)", () => {
	let queueDir: string;
	beforeEach(() => {
		queueDir = join(scratch("understand-queue-"), "local", "shop");
	});

	function snapshots(machines: FakeMachines, model?: UnderstandModel, logs: string[] = []) {
		return new RunnableSnapshots({
			machines: async () => ({ machines }),
			...(model ? { model } : {}),
			log: (line) => logs.push(line),
		});
	}

	it("reuses the record while the lockfile is unchanged, and makes it again when the lockfile changes", async () => {
		const { repo, head, commit } = makeRepo(NODE_FILES);
		const machines = new FakeMachines();
		const logs: string[] = [];
		const made = snapshots(machines, undefined, logs);
		const first = await made.runnableFor({
			repo,
			projectKey: "local/shop",
			commit: head(),
			queueDir,
			budgetLeftUsd: 5,
		});
		expect(first).toMatchObject({
			made: true,
			reused: false,
			runnable: { ok: true, snapshotId: "snap-1:default", setup: ["npm ci"] },
		});
		expect(first.runnable.checks.length).toBe(2);
		expect(readSnapshotRecord(queueDir)?.files["package-lock.json"]).toBeDefined();
		// Detection read the commit in a clean copy, which is gone again.
		expect(git(repo, "worktree", "list").split("\n")).toHaveLength(1);

		const code = commit({ "src/index.ts": "export const one = 2;\n" });
		const again = await made.runnableFor({
			repo,
			projectKey: "local/shop",
			commit: code,
			queueDir,
			budgetLeftUsd: 5,
		});
		expect(again).toMatchObject({ reused: true, made: false, costUsd: 0, runnable: first.runnable });
		expect(machines.tries).toHaveLength(1);

		const lock = commit({ "package-lock.json": '{"lockfileVersion":3}\n' });
		const rebuilt = await made.runnableFor({
			repo,
			projectKey: "local/shop",
			commit: lock,
			queueDir,
			budgetLeftUsd: 5,
		});
		expect(rebuilt).toMatchObject({
			reused: false,
			made: true,
			stale: "package-lock.json changed since it was made",
		});
		expect(machines.tries).toHaveLength(2);
		expect(readSnapshotRecord(queueDir)?.commit).toBe(lock);
		expect(logs).toContain(
			"this repository's runnable snapshot is made again: package-lock.json changed since it was made",
		);
	});

	it("makes it again when the blueprint changes, its snapshot is gone, Relay made it differently, or a person asks", async () => {
		const { repo, head } = makeRepo(NODE_FILES);
		const machines = new FakeMachines();
		const made = snapshots(machines);
		const ask = (rebuild = false) =>
			made.runnableFor({ repo, projectKey: "local/shop", commit: head(), queueDir, budgetLeftUsd: 5, rebuild });
		await ask();
		write(repo, { ".relay/blueprint.yaml": "initialize:\n  - npm ci\ntest:\n  - npm test\n" });
		expect(await ask()).toMatchObject({
			made: true,
			stale: "the blueprint's setup or checks (.relay/blueprint.yaml) changed since it was made",
		});
		expect(machines.tries[1]?.recipe).toMatchObject({ from: "blueprint", checks: ["npm test"] });
		machines.kept.clear();
		expect(await ask()).toMatchObject({ made: true, stale: "its E2B snapshot is no longer kept" });
		const record = readSnapshotRecord(queueDir);
		if (!record) throw new Error("expected a record");
		writeSnapshotRecord(queueDir, { ...record, recipe: SNAPSHOT_RECIPE - 1 });
		expect(await ask()).toMatchObject({ made: true, stale: "it was made by an older Relay" });
		expect(await ask(true)).toMatchObject({ made: true, reused: false });
		expect(machines.tries).toHaveLength(5);
	});

	it("follows the blueprint's setup and checks, not the rest of it", async () => {
		const { repo, head } = makeRepo(NODE_FILES);
		const machines = new FakeMachines();
		const made = snapshots(machines);
		const ask = () =>
			made.runnableFor({ repo, projectKey: "local/shop", commit: head(), queueDir, budgetLeftUsd: 5 });
		write(repo, { ".relay/blueprint.yaml": "initialize:\n  - npm ci\ntest:\n  - npm test\n" });
		expect(await ask()).toMatchObject({ made: true });
		// Only what the queue may change does not touch how the repository is set up and checked.
		write(repo, {
			".relay/blueprint.yaml": 'initialize:\n  - npm ci\ntest:\n  - npm test\nscope:\n  allow: ["src/**"]\n',
		});
		expect(await ask()).toMatchObject({ reused: true });
		write(repo, {
			".relay/blueprint.yaml":
				'initialize:\n  - npm ci\ntest:\n  - npm test\nlint:\n  - npm run lint\nscope:\n  allow: ["src/**"]\n',
		});
		expect(await ask()).toMatchObject({
			made: true,
			stale: "the blueprint's setup or checks (.relay/blueprint.yaml) changed since it was made",
		});
		expect(machines.tries.at(-1)?.recipe.checks).toEqual(["npm test", "npm run lint"]);
		// Its services and secret names are part of the setup it gives.
		write(repo, {
			".relay/blueprint.yaml":
				'initialize:\n  - npm ci\ntest:\n  - npm test\nlint:\n  - npm run lint\nsecrets:\n  - DATABASE_URL\nscope:\n  allow: ["src/**"]\n',
		});
		expect(await ask()).toMatchObject({ made: true });
		expect(machines.tries).toHaveLength(3);
	});

	it("fingerprints the compose files, the lint, type and test settings detection reads, and .NET projects", async () => {
		const { repo, commit } = makeRepo(NODE_FILES);
		const before = await setupFingerprint(repo, commit({}));
		const after = await setupFingerprint(
			repo,
			commit({
				"compose.yaml": "services:\n  postgres:\n    image: postgres\n",
				"ruff.toml": "line-length = 100\n",
				"pytest.ini": "[pytest]\n",
				"Shop.csproj": "<Project />\n",
				"docs/guide.md": "words\n",
			}),
		);
		expect(changedSetupFiles(before, after)).toEqual(["Shop.csproj", "compose.yaml", "pytest.ini", "ruff.toml"]);
		expect(isSetupFile("Taskfile.dist.yml")).toBe(true);
		expect(isSetupFile("App.sln")).toBe(true);
		expect(isSetupFile("notes.txt")).toBe(false);
	});

	it("makes one snapshot for tasks that start together", async () => {
		const { repo, head } = makeRepo(NODE_FILES);
		const machines = new FakeMachines();
		const made = snapshots(machines);
		const both = await Promise.all(
			[1, 2].map(() =>
				made.runnableFor({ repo, projectKey: "local/shop", commit: head(), queueDir, budgetLeftUsd: 5 }),
			),
		);
		expect(machines.tries).toHaveLength(1);
		expect(both[0]).toBe(both[1]);
	});

	it("keeps no record of trouble or of a machine it cannot have, so the next task tries again", async () => {
		const { repo, head } = makeRepo(NODE_FILES);
		const troubled = new RunnableSnapshots({
			machines: async () => ({
				machines: new FakeMachines(undefined, { trouble: "E2B could not set up a clean machine: HTTP 500" }),
			}),
		});
		const answer = await troubled.runnableFor({
			repo,
			projectKey: "local/shop",
			commit: head(),
			queueDir,
			budgetLeftUsd: 5,
		});
		expect(answer).toMatchObject({
			made: false,
			runnable: { ok: false, checks: [], why: "E2B could not set up a clean machine: HTTP 500" },
		});
		expect(existsSync(recordPath(queueDir))).toBe(false);
		const keyless = new RunnableSnapshots({
			machines: async () => ({
				unavailable: "no E2B key is set (E2B_API_KEY), so it could not be tried in a clean machine",
			}),
		});
		expect(
			(await keyless.runnableFor({ repo, projectKey: "local/shop", commit: head(), queueDir, budgetLeftUsd: 5 }))
				.runnable,
		).toEqual({
			ok: false,
			checks: [],
			why: "no E2B key is set (E2B_API_KEY), so it could not be tried in a clean machine",
		});
		expect(existsSync(recordPath(queueDir))).toBe(false);
	});

	it("shows the repair the repository's files and the failing output, with secrets taken out", async () => {
		const { repo } = makeRepo({
			...NODE_FILES,
			"README.md": "Run npm ci, then npm test.\n",
			".env.local": "STRIPE_KEY=sk_live_never_shown\n",
		});
		const request = await buildRepairRequest({
			dir: repo,
			recipe: recipe({ secrets: ["STRIPE_KEY"] }),
			failed: { stage: "check", run: run("npm test", 1, "STRIPE_KEY=sk_test_secret\nError: cannot find module\n") },
			passed: ["npm run lint"],
			alsoFailed: [],
		});
		expect(request).toContain("The check `npm test` failed (exit 1)");
		expect(request).toContain("Error: cannot find module");
		expect(request).toContain("`npm run lint`");
		expect(request).toContain("Run npm ci, then npm test.");
		expect(request).toContain('<file path="package.json">');
		expect(request).not.toContain("sk_test_secret");
		expect(request).not.toContain("sk_live_never_shown");
		expect(request).not.toContain(".env.local");
	});
});

describe("Understand, end to end with fakes (D-100)", () => {
	let root: string;
	let supervisorHome: string;
	beforeEach(() => {
		root = scratch("understand-e2e-");
		supervisorHome = join(root, "agent", "supervisor");
	});

	function task(repo: string, commit: string, over: Partial<MetaTask> = {}): MetaTask {
		return {
			id: "t0001",
			repoDir: repo,
			projectKey: "local/shop",
			request: "Fix the crash in src/index.ts when the list is empty",
			baseCommit: commit,
			budgetUsd: 5,
			...over,
		};
	}

	it("sizes a clear task by the rules alone, finds the repository runnable, and says why", async () => {
		const { repo, head } = makeRepo(NODE_FILES);
		const { model, asked } = fakeModel();
		const understand = createUnderstand({
			supervisorHome,
			model,
			machines: async () => ({ machines: new FakeMachines() }),
		});
		const result = await understand(task(repo, head()));
		expect(result).toMatchObject({
			kind: "bug",
			difficulty: "easy",
			runnable: { ok: true, snapshotId: "snap-1:default", setup: ["npm ci"] },
			costUsd: 0.01,
		});
		expect(asked.classify).toHaveLength(0);
		expect(result.reason).toContain('Kind bug: the request starts with "fix"');
		expect(result.reason).toContain("Difficulty easy: it names one file, src/index.ts");
		expect(result.reason).toContain("Its own checks run in a clean machine: 2 checks");
		expect(existsSync(join(queueDirOf(supervisorHome, "local/shop"), "runnable.json"))).toBe(true);
	});

	it("reuses the queue's own profile of the task from its file", async () => {
		const { repo, head } = makeRepo(NODE_FILES);
		const queueDir = queueDirOf(supervisorHome, "local/shop");
		const store = await QueueStore.init(queueDir, {
			repo: { owner: "local", name: "shop", path: repo },
			baseBranch: "main",
		});
		const { task: queued } = await store.addTask({
			title: "Make the dashboard nicer",
			brief: "Make the dashboard nicer",
			profile: profile("L", "high", "tests"),
		});
		const { model, asked } = fakeModel();
		const understand = createUnderstand({
			supervisorHome,
			model,
			machines: async () => ({ machines: new FakeMachines() }),
		});
		const result = await understand(task(repo, head(), { id: queued.id, request: "Make the dashboard nicer" }));
		expect(result).toMatchObject({ kind: "test", difficulty: "hard" });
		expect(result.reason).toContain("the planner sized it L with high risk");
		expect(asked.classify).toHaveLength(0);
	});

	it("asks the fast model only about what the rules are not sure of, and counts what it cost", async () => {
		const { repo, head } = makeRepo(NODE_FILES);
		const { model, asked } = fakeModel({
			classify: [
				{
					value: { kind: "feature", difficulty: "medium", because: "a new screen" },
					costUsd: 0.004,
					model: "faux/light",
				},
			],
		});
		const understand = createUnderstand({
			supervisorHome,
			model,
			machines: async () => ({ machines: new FakeMachines() }),
		});
		const result = await understand(task(repo, head(), { request: "Make the dashboard nicer" }));
		expect(asked.classify).toHaveLength(1);
		expect(asked.classify[0]).toMatchObject({ request: "Make the dashboard nicer", kind: { sure: false } });
		expect(result).toMatchObject({ kind: "feature", difficulty: "medium" });
		expect(result.costUsd).toBeCloseTo(0.014, 6);
		expect(result.reason).toContain("Kind feature: the fast model (faux/light) judged it: a new screen");
	});

	it("keeps the rules' guess when the budget has no room for a model call, or the model cannot answer", async () => {
		const { repo, head } = makeRepo(NODE_FILES);
		const { model, asked } = fakeModel({ classify: [{ error: "offline mode is on (RELAY_OFFLINE)", costUsd: 0 }] });
		const understand = createUnderstand({
			supervisorHome,
			model,
			machines: async () => ({ machines: new FakeMachines() }),
		});
		const poor = await understand(task(repo, head(), { request: "Make the dashboard nicer", budgetUsd: 0.001 }));
		expect(asked.classify).toHaveLength(0);
		expect(poor.reason).toContain("the rules' best guess, since the task's budget leaves nothing for a model call");
		const offline = await understand(task(repo, head(), { request: "Make the dashboard nicer" }));
		expect(asked.classify).toHaveLength(1);
		expect(offline.kind).toBe("other");
		expect(offline.reason).toContain("offline mode is on (RELAY_OFFLINE)");
	});

	it("still answers when the repository cannot be made runnable, so the task runs without clean checks", async () => {
		const { repo, head } = makeRepo(NODE_FILES);
		const understand = createUnderstand({
			supervisorHome,
			machines: async () => ({
				unavailable: "no E2B key is set (E2B_API_KEY), so it could not be tried in a clean machine",
			}),
			facts: () => ({
				files: async () => {
					throw new Error("git is gone");
				},
				mentioning: async () => [],
			}),
		});
		const result = await understand(task(repo, head()));
		expect(result.runnable).toEqual({
			ok: false,
			checks: [],
			why: "no E2B key is set (E2B_API_KEY), so it could not be tried in a clean machine",
		});
		expect(result.reason).toContain("so the arms get no clean checks: no E2B key is set");
		expect(result.kind).toBe("bug");
	});

	it("names the repository to E2B as the queue's own sandboxes do", () => {
		expect(sandboxRepoKeyOf("Acme/Shop")).toBe(
			execFileSync(
				"node",
				[
					"-e",
					"process.stdout.write(require('crypto').createHash('sha256').update('github:acme/shop').digest('hex'))",
				],
				{
					encoding: "utf8",
				},
			),
		);
		expect(sandboxRepoKeyOf("local/shop-1a2b3c4d")).not.toBe(sandboxRepoKeyOf("Local/shop-1a2b3c4d"));
		expect(queueDirOf("/home", "acme/shop")).toBe(join("/home", "acme", "shop"));
	});
});

describe("the fast model's answers (D-100)", () => {
	it("reads a classify answer, and refuses one outside the lists", () => {
		expect(checkClassifyAnswer({ kind: "Bug", difficulty: "easy", reason: "a crash" })).toEqual({
			ok: true,
			value: { kind: "bug", difficulty: "easy", because: "a crash" },
		});
		expect(checkClassifyAnswer({ kind: "epic", difficulty: "huge" })).toMatchObject({ ok: false });
	});

	it("reads a repair answer, with no fix as an answer too", () => {
		expect(checkRepairAnswer({ fix: false, reason: "the code fails" })).toEqual({
			ok: true,
			value: { fix: false, systemPackages: [], setup: [], checks: [], because: "the code fails" },
		});
		expect(
			checkRepairAnswer({
				fix: true,
				system_packages: ["libpq-dev"],
				setup: ["npm ci"],
				checks: [" npm test "],
				reason: "x",
			}),
		).toEqual({
			ok: true,
			value: { fix: true, systemPackages: ["libpq-dev"], setup: ["npm ci"], checks: ["npm test"], because: "x" },
		});
		expect(checkRepairAnswer({ fix: true, setup: "npm ci" })).toMatchObject({ ok: false });
		expect(checkRepairAnswer({ command: "npm ci" })).toMatchObject({ ok: false });
	});

	it("asks nothing, and costs nothing, when offline mode is on", async () => {
		let asked = false;
		const model = fastTierModel({
			services: async () => {
				asked = true;
				throw new Error("not used");
			},
			env: { RELAY_OFFLINE: "1" },
		});
		const reply = await model.classify({
			request: "x",
			kind: { value: "other", sure: false, why: "" },
			difficulty: { value: "medium", sure: false, why: "" },
		});
		expect(reply).toEqual({ error: "offline mode is on (RELAY_OFFLINE)", costUsd: 0 });
		expect(asked).toBe(false);
	});
});

describe("relay queue runnable (D-100)", () => {
	let previousAgentDir: string | undefined;
	let agentDir: string;
	let lines: string[];
	const print = (line: string) => lines.push(line);

	beforeEach(() => {
		previousAgentDir = process.env[ENV_AGENT_DIR];
		agentDir = join(scratch("understand-cli-"), "agent");
		process.env[ENV_AGENT_DIR] = agentDir;
		lines = [];
	});

	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
	});

	it("says it has not been tried, makes it on --rebuild, and says when it goes out of date", async () => {
		const { repo, commit } = makeRepo(NODE_FILES);
		const machines = new FakeMachines((command) => (command === "npm run lint" ? { exit: 1 } : { exit: 0 }));
		const { model } = fakeModel({
			repair: [
				{ value: { fix: false, systemPackages: [], setup: [], checks: [], because: "lint errors" }, costUsd: 0 },
			],
		});
		const options = { print, machines: async () => ({ machines }), model, now: () => Date.UTC(2026, 9, 24, 7, 10) };

		expect(await runQueueRunnable([], repo, options)).toBe(0);
		expect(lines).toEqual([
			"This repository has not been tried in a clean machine yet.",
			"The next queue task tries it, or run relay queue runnable --rebuild.",
		]);

		lines = [];
		expect(await runQueueRunnable(["--rebuild"], repo, options)).toBe(0);
		const said = lines.join("\n");
		expect(said).toContain("Runs in a clean machine: yes, found 24 Oct 2026 07:10 UTC at commit");
		expect(said).toContain("Read from: npm (package-lock.json), vitest");
		expect(said).toContain("Set up with: npm ci");
		expect(said).toContain("Left out: npm run lint (exit 1 in a clean machine)");
		expect(said).toContain("Snapshot: snap-1:default");
		expect(said).toContain("Up to date: no lockfile, setup file or setup in the blueprint has changed since.");

		commit({ "package-lock.json": '{"lockfileVersion":3}\n' });
		lines = [];
		expect(await runQueueRunnable([], repo, options)).toBe(0);
		expect(lines.at(-1)).toBe(
			"Out of date: package-lock.json changed since it was made. The next queue task makes it again, or run relay queue runnable --rebuild.",
		);

		lines = [];
		expect(await runQueueRunnable(["--json"], repo, options)).toBe(0);
		const json = JSON.parse(lines.join("\n")) as { upToDate: boolean; stale: string; record: { ok: boolean } };
		expect(json).toMatchObject({
			upToDate: false,
			stale: "package-lock.json changed since it was made",
			record: { ok: true },
		});
	});

	it("says plainly when it cannot be made again, and shows what was found before", async () => {
		const { repo } = makeRepo(NODE_FILES);
		const keyless = {
			print,
			machines: async () => ({
				unavailable: "no E2B key is set (E2B_API_KEY), so it could not be tried in a clean machine",
			}),
			model: fakeModel().model,
		};
		expect(await runQueueRunnable(["--rebuild"], repo, keyless)).toBe(1);
		expect(lines).toContain(
			"It could not be made again: no E2B key is set (E2B_API_KEY), so it could not be tried in a clean machine.",
		);
	});

	it("is a queue command while the switch is on", async () => {
		const { repo } = makeRepo(NODE_FILES);
		const previous = process.env[UNDERSTAND_ENV];
		process.env[UNDERSTAND_ENV] = "1";
		const logged: string[] = [];
		const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
			logged.push(String(line));
		});
		try {
			expect(await runQueueCommand(["runnable"], repo)).toBe(0);
		} finally {
			spy.mockRestore();
			if (previous === undefined) delete process.env[UNDERSTAND_ENV];
			else process.env[UNDERSTAND_ENV] = previous;
		}
		expect(logged[0]).toBe("This repository has not been tried in a clean machine yet.");
		expect(existsSync(agentDir)).toBe(false);
	});

	it("prints a repository that is not runnable in plain words", () => {
		const lines = describeRecord(
			{
				version: 1,
				recipe: SNAPSHOT_RECIPE,
				at: "2026-10-24T07:10:00.000Z",
				commit: "a".repeat(40),
				ok: false,
				why: "its setup failed in a clean machine: `npm ci` ended with exit 1",
				systemPackages: [],
				setup: ["npm ci"],
				checks: [],
				leftOut: [],
				from: "detected",
				read: "npm (package-lock.json)",
				files: {},
				repaired: false,
				tries: [],
				costUsd: 0.02,
			},
			undefined,
		);
		expect(lines.slice(0, 2)).toEqual([
			"Runs in a clean machine: no, found 24 Oct 2026 07:10 UTC at commit aaaaaaaaaaaa. Its setup failed in a clean machine: `npm ci` ended with exit 1.",
			"Its tasks still run; their attempts just get no clean checks.",
		]);
		expect(lines).toContain("It cost: $0.02");
	});

	it("has help in plain words", () => {
		const spec = QUEUE_RUNNABLE_SPECS[0]!;
		const help = [spec.usage, spec.summary, spec.description, ...(spec.options ?? [])].join("\n");
		expect(spec.path).toEqual(["queue", "runnable"]);
		expect(help).toContain("queue runnable [--rebuild] [--json]");
		expect(help).not.toMatch(/\b(deciders?|worktrees?|parked|gates?|tiers?)\b/iu);
	});
});

describe("what is kept (D-100)", () => {
	it("keeps the record beside the queue's other files", () => {
		const queueDir = join(scratch("understand-file-"), "local", "shop");
		expect(recordPath(queueDir)).toBe(join(queueDir, "runnable.json"));
		expect(readSnapshotRecord(queueDir)).toBeUndefined();
		mkdirSync(queueDir, { recursive: true });
		writeFileSync(recordPath(queueDir), "not json");
		expect(readSnapshotRecord(queueDir)).toBeUndefined();
		writeFileSync(recordPath(queueDir), JSON.stringify({ version: 2 }));
		expect(readSnapshotRecord(queueDir)).toBeUndefined();
		expect(JSON.parse(readFileSync(recordPath(queueDir), "utf8"))).toEqual({ version: 2 });
	});
});
