/**
 * D-100 and D-101, amended 25 Oct 2026 (round 3): the router chooses by the repository's language and size too.
 * Covered: Understand's main languages and size from fixture repositories (vendored and generated folders left out,
 * headers, prose and data, the size edges, lines counted at the commit), the starting table's rows that match on them,
 * the outcome lines and imported benchmark lines that carry them, and learning by the finer groups with the fall back
 * to the coarser one, said in the plan's reason. Fixture repositories in temp folders, made-up outcomes and fake
 * harness answers only: no model, no E2B, no GitHub, no `claude` is run.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { queueDirFor, resolveRepoIdentity } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runRouterCommand } from "../src/cli/router-command.js";
import { archProblems, relayArch } from "../src/core/arch/arch.js";
import type { RelayArch, RelayArchRouter } from "../src/core/arch/schema.js";
import { describeArch } from "../src/core/arch/words.js";
import { featuresOf, parseOutcomeFeatures, repositoryWords } from "../src/core/meta/router/features.js";
import type { Usability } from "../src/core/meta/router/harnesses.js";
import {
	buildRouterTable,
	chooseFromGroups,
	type RouterTable,
	readRouterTable,
} from "../src/core/meta/router/learn.js";
import { planRoute } from "../src/core/meta/router/route.js";
import {
	createRecordOutcomes,
	importSharedOutcomes,
	outcomesPath,
	parseArmOutcome,
	readOutcomes,
	readSharedOutcomes,
	repositoryDir,
} from "../src/core/meta/router/store.js";
import { armSetKey, matchingRow, routerRules } from "../src/core/meta/router/table.js";
import type {
	ArmOutcome,
	ArmSpec,
	BuiltInHarnessId,
	FinishedAttempt,
	HarnessId,
	MetaTask,
	PickResult,
	RepoSizeBucket,
	TaskDifficulty,
	TaskKind,
	TaskProfile,
} from "../src/core/meta/types.js";
import { gitRepoFacts } from "../src/core/meta/understand/repo-facts.js";
import {
	languagesByFile,
	mainLanguages,
	repoShape,
	sizeBucket,
	vendoredOrGenerated,
} from "../src/core/meta/understand/repo-shape.js";
import type { RepoFacts } from "../src/core/meta/understand/rules.js";
import { createUnderstand, understandFor } from "../src/core/meta/understand/understand.js";

const NOW = Date.parse("2026-10-26T06:00:00.000Z");
const PROJECT = "acme/app";
const ARCH = relayArch();
const RULES = routerRules(ARCH);
const MIN = ARCH.selfModel.minSamples;
/** Small edges, so a fixture repository of a few files can be every size. */
const EDGES: NonNullable<RelayArchRouter["repoSizes"]> = {
	medium: { files: 5, lines: 50 },
	large: { files: 20, lines: 500 },
};

let root: string;
let agentDir: string;
let queueDir: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "meta-features-")));
	agentDir = join(root, "agent");
	queueDir = repositoryDir(agentDir, PROJECT);
	mkdirSync(queueDir, { recursive: true });
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", ["-c", "user.name=Relay Test", "-c", "user.email=test@example.com", ...args], {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trim();
}

/** A repository on `main` with these files committed; returns it and its commit. */
function makeRepo(files: Record<string, string | Buffer>, name = "shop"): { repo: string; commit: string } {
	const repo = join(root, name);
	for (const [path, content] of Object.entries(files)) {
		mkdirSync(dirname(join(repo, path)), { recursive: true });
		writeFileSync(join(repo, path), content);
	}
	git(repo, "init", "-q", "-b", "main");
	git(repo, "add", "-A");
	git(repo, "commit", "-q", "-m", "init");
	return { repo: realpathSync(repo), commit: git(repo, "rev-parse", "HEAD") };
}

/** `count` lines of text. */
function lines(count: number, word = "x"): string {
	return `${Array.from({ length: count }, (_, index) => `${word} ${index}`).join("\n")}\n`;
}

function bytes(size: number): string {
	return "a".repeat(size);
}

describe("what the repository is written in and how big it is (D-100, amended)", () => {
	it("names the main languages by size, leaving vendored and generated folders out", async () => {
		const { repo, commit } = makeRepo({
			"src/app.ts": bytes(2000),
			"src/view.tsx": bytes(1000),
			"scripts/build.sh": bytes(400),
			"docs/README.md": bytes(5000),
			"data.json": "{}\n",
			"node_modules/lodash/index.js": bytes(50_000),
			"packages/web/dist/app.js": bytes(30_000),
			"web/app.min.js": bytes(20_000),
			"src/arch.generated.ts": bytes(40_000),
			"package-lock.json": "{}\n",
		});
		const shape = await repoShape(gitRepoFacts(repo, commit), EDGES);
		// TypeScript 3000 bytes and Shell 400 (an eighth of the code); Markdown and JSON are not languages here.
		expect(shape.languages).toEqual(["TypeScript", "Shell"]);
		expect(shape.repoSize).toEqual({ bucket: "medium", files: 5, lines: 5 });
		expect(shape.words).toBe(
			"The repository is written mostly in TypeScript (88%), then Shell (12%), and it is medium: 5 files, 5 lines, with 5 vendored or generated files left out.",
		);
		for (const path of [
			"node_modules/lodash/index.js",
			"a/vendor/b.go",
			"packages/web/dist/app.js",
			"web/app.min.js",
			"src/arch.generated.ts",
			"api/v1/service.pb.go",
			"proto/thing_pb2.py",
			"Cargo.lock",
			"go.sum",
		]) {
			expect(vendoredOrGenerated(path), path).toBe(true);
		}
		for (const path of ["src/build.ts", "vendored.ts", "lib/distance.py", "README.md"]) {
			expect(vendoredOrGenerated(path), path).toBe(false);
		}
	});

	it("keeps at most three main languages, each other than the largest with a tenth of the code", () => {
		const files = new Map([
			["a.py", 5000],
			["b.go", 3000],
			["c.rs", 1500],
			["d.c", 1000],
			["e.sh", 400],
		]);
		expect(mainLanguages(files).map((each) => each.name)).toEqual(["Python", "Go", "Rust"]);
		files.set("d.c", 4000);
		expect(mainLanguages(files).map((each) => each.name)).toEqual(["Python", "C", "Go"]);
		expect(
			mainLanguages(
				new Map([
					["README.md", 9000],
					["config.yaml", 300],
					["data.json", 200],
				]),
			),
		).toEqual([]);
	});

	it("gives a .h header to whichever of C, C++ and Objective-C the repository has more of", () => {
		expect(languagesByFile(["a.cpp", "b.cc", "x.h", "main.c"]).get("x.h")).toBe("C++");
		expect(languagesByFile(["a.c", "x.h"]).get("x.h")).toBe("C");
		expect(languagesByFile(["a.m", "b.m", "x.h"]).get("x.h")).toBe("Objective-C");
		expect(languagesByFile(["x.h"]).get("x.h")).toBe("C");
		expect(languagesByFile(["Makefile", "LICENSE"]).size).toBe(0);
	});

	it("buckets the size by relay.arch's edges, by either the files or the lines", () => {
		expect(sizeBucket(3, 10, EDGES)).toBe("small");
		expect(sizeBucket(3, 60, EDGES)).toBe("medium");
		expect(sizeBucket(6, 10, EDGES)).toBe("medium");
		expect(sizeBucket(25, 10, EDGES)).toBe("large");
		expect(sizeBucket(3, 600, EDGES)).toBe("large");
		// Lines git could not count leave the files to decide.
		expect(sizeBucket(3, undefined, EDGES)).toBe("small");
		expect(sizeBucket(6, undefined, EDGES)).toBe("medium");
		const real = RULES.repoSizes;
		expect(real).toEqual({ medium: { files: 100, lines: 10_000 }, large: { files: 2000, lines: 200_000 } });
		if (!real) throw new Error("relay.arch has no repository sizes");
		expect(sizeBucket(40, 4000, real)).toBe("small");
		expect(sizeBucket(150, 4000, real)).toBe("medium");
		expect(sizeBucket(900, 250_000, real)).toBe("large");
	});

	it("counts lines from the commit, not the working tree, and leaves binary files out", async () => {
		const { repo, commit } = makeRepo({
			"a.ts": lines(3),
			"we:ird name.ts": lines(2),
			"logo.png": Buffer.from([0, 1, 2, 0, 255, 0]),
		});
		writeFileSync(join(repo, "a.ts"), lines(300));
		writeFileSync(join(repo, "loose.ts"), lines(40));
		const facts = gitRepoFacts(repo, commit);
		const counted = await facts.lines?.();
		expect(counted && Object.fromEntries(counted)).toEqual({ "a.ts": 3, "we:ird name.ts": 2 });
		const shape = await repoShape(facts, EDGES);
		expect(shape.repoSize).toEqual({ bucket: "small", files: 3, lines: 5 });
	});

	it("is in the profile Understand gives, with its words in the reason", async () => {
		const { repo, commit } = makeRepo({
			"src/index.ts": lines(30),
			"src/list.ts": lines(30),
			"tools/run.py": "print(1)\n",
		});
		const understand = createUnderstand({
			supervisorHome: join(agentDir, "supervisor"),
			machines: async () => ({ unavailable: "no E2B key is set (E2B_API_KEY)" }),
			arch: { ...ARCH, router: { ...RULES, repoSizes: EDGES } },
		});
		const task: MetaTask = {
			id: "t0001",
			repoDir: repo,
			projectKey: "local/shop",
			request: "Fix the crash in src/index.ts when the list is empty",
			baseCommit: commit,
			budgetUsd: 5,
		};
		const profile = await understand(task);
		expect(profile.languages).toEqual(["TypeScript"]);
		expect(profile.repoSize).toEqual({ bucket: "medium", files: 3, lines: 61 });
		expect(profile.reason).toContain(
			"The repository is written in TypeScript, and it is medium: 3 files, 61 lines. Its own checks do not run",
		);
		expect(featuresOf(profile)).toEqual({ language: "TypeScript", size: "medium" });

		// relay.arch without the edges: the languages, and no size.
		const noEdges = createUnderstand({
			supervisorHome: join(agentDir, "supervisor"),
			machines: async () => ({ unavailable: "no E2B key is set (E2B_API_KEY)" }),
			arch: { ...ARCH, router: { ...RULES, repoSizes: undefined } },
		});
		const unsized = await noEdges(task);
		expect(unsized.languages).toEqual(["TypeScript"]);
		expect(unsized.repoSize).toBeUndefined();
		expect(unsized.reason).toContain("The repository is written in TypeScript: 3 files, 61 lines.");
	});

	it("reads a commit once for the tasks of one Understand", async () => {
		const { repo, commit } = makeRepo({ "main.go": lines(4) });
		const understand = createUnderstand({
			supervisorHome: join(agentDir, "supervisor"),
			machines: async () => ({ unavailable: "no E2B key is set (E2B_API_KEY)" }),
		});
		const task: MetaTask = {
			id: "t0001",
			repoDir: repo,
			projectKey: "local/shop",
			request: "Fix the crash in main.go",
			baseCommit: commit,
			budgetUsd: 5,
		};
		expect((await understand(task)).languages).toEqual(["Go"]);
		// With git gone, the next task of the same commit still has what was read for the first.
		rmSync(join(repo, ".git"), { recursive: true, force: true });
		const again = await understand({ ...task, id: "t0002" });
		expect(again.languages).toEqual(["Go"]);
		expect(again.repoSize).toEqual({ bucket: "small", files: 1, lines: 4 });
		// Another commit is read afresh, and what cannot be read is said.
		const other = await understand({ ...task, id: "t0003", baseCommit: "b".repeat(40) });
		expect(other.languages).toBeUndefined();
		expect(other.reason).toContain("Its languages and size could not be read");
	});

	it("says so when git cannot list the files or count the lines, and the task is still understood", async () => {
		const { repo, commit } = makeRepo({ "src/index.ts": lines(3) });
		const task: MetaTask = {
			id: "t0001",
			repoDir: repo,
			projectKey: "local/shop",
			request: "Fix the crash in src/index.ts",
			baseCommit: commit,
			budgetUsd: 5,
		};
		const machines = async () => ({ unavailable: "no E2B key is set (E2B_API_KEY)" });
		const broken: RepoFacts = {
			files: async () => {
				throw new Error("git is gone");
			},
			mentioning: async () => [],
		};
		const lost = await createUnderstand({
			supervisorHome: join(agentDir, "supervisor"),
			machines,
			facts: () => broken,
		})(task);
		expect(lost.kind).toBe("bug");
		expect(lost.languages).toBeUndefined();
		expect(lost.repoSize).toBeUndefined();
		expect(lost.reason).toContain("Its languages and size could not be read: git is gone.");

		const slow: RepoFacts = {
			files: async () => new Map([["src/index.ts", 40]]),
			mentioning: async () => [],
			lines: async () => {
				throw new Error("timed out");
			},
		};
		const uncounted = await createUnderstand({
			supervisorHome: join(agentDir, "supervisor"),
			machines,
			facts: () => slow,
		})(task);
		expect(uncounted.repoSize).toEqual({ bucket: "small", files: 1 });
		expect(uncounted.reason).toContain("and it is small: 1 file, its lines not counted in time.");
	});

	it("reads nothing while Understand is off", async () => {
		const understand = understandFor({
			agentDir,
			services: async () => {
				throw new Error("not asked");
			},
			env: {},
		});
		const profile = await understand({
			id: "t0001",
			repoDir: join(root, "nowhere"),
			projectKey: "local/shop",
			request: "Fix it",
			baseCommit: "a".repeat(40),
			budgetUsd: 5,
		});
		expect(profile.languages).toBeUndefined();
		expect(profile.repoSize).toBeUndefined();
	});
});

// ── The router ──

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

function profile(
	kind: TaskKind,
	difficulty: TaskDifficulty,
	repository: { language?: string; size?: RepoSizeBucket } = {},
): TaskProfile {
	return {
		kind,
		difficulty,
		runnable: { ok: true, checks: ["npm test"], snapshotId: "snap_1" },
		reason: "made up",
		...(repository.language ? { languages: [repository.language] } : {}),
		...(repository.size ? { repoSize: { bucket: repository.size, files: 10, lines: 100 } } : {}),
	};
}

const ALL_USABLE: Record<HarnessId, Usability> = {
	relay: { usable: true, why: "Relay is always here" },
	"claude-code": { usable: true, why: "Claude Code is installed and signed in here" },
	codex: { usable: true, why: "Codex is installed and signed in here" },
};
const NO_CLAUDE: Record<HarnessId, Usability> = {
	...ALL_USABLE,
	"claude-code": { usable: false, why: "Claude Code is not installed here" },
};

/** Relay's own harnesses only: these arms are also starting-table rows, which name no declared harness. */
type Arm = { harness: BuiltInHarnessId; strategy: ArmSpec["strategy"] };
const RELAY: Arm = { harness: "relay", strategy: "direct" };
const RELAY_PLAN: Arm = { harness: "relay", strategy: "plan-first" };
const RELAY_REPRO: Arm = { harness: "relay", strategy: "reproduce-first" };
const CLAUDE: Arm = { harness: "claude-code", strategy: "direct" };
const TWO_KEY = armSetKey([RELAY, CLAUDE]);

let runSeq = 0;
/** `count` runs of `arms` on hard bug fixes, the first `proven` of them proven, in a repository of this language and size. */
function runs(
	arms: readonly Arm[],
	count: number,
	proven: number,
	options: { language?: string; size?: RepoSizeBucket; project?: string; usd?: number } = {},
): ArmOutcome[] {
	return Array.from({ length: count }, (_, index) => {
		runSeq += 1;
		const at = new Date(NOW - 86_400_000 + runSeq * 1000).toISOString();
		return arms.map(
			(arm, armIndex): ArmOutcome => ({
				at,
				projectKey: options.project ?? PROJECT,
				taskId: `t${String(runSeq).padStart(4, "0")}`,
				kind: "bug",
				difficulty: "hard",
				arm: { ...arm, model: "default", budgetUsd: 4, where: "local" },
				ending: "finished",
				verified: index < proven && armIndex === 0,
				picked: index < proven && armIndex === 0,
				costUsd: options.usd ?? 1,
				durationMs: 60_000,
				armId: `a${armIndex + 1}`,
				...(options.language ? { language: options.language } : {}),
				...(options.size ? { repoSize: options.size } : {}),
			}),
		);
	}).flat();
}

function table(local: readonly ArmOutcome[], shared: readonly ArmOutcome[] = []): RouterTable {
	return buildRouterTable({ projectKey: PROJECT, local, shared, now: NOW, arch: ARCH });
}

function plan(
	routerTable: RouterTable | undefined,
	taskProfile: TaskProfile,
	usability: Record<HarnessId, Usability> = ALL_USABLE,
	rules: RelayArchRouter = RULES,
) {
	return planRoute({
		task: metaTask(),
		profile: taskProfile,
		rules,
		minSamples: MIN,
		...(routerTable ? { table: routerTable } : {}),
		usability,
	});
}

describe("the starting table's rows may match on the repository's language and size (D-101, amended)", () => {
	const rules: RelayArchRouter = {
		...RULES,
		table: [
			{
				id: "large-hard",
				difficulty: ["hard"],
				sizes: ["large"],
				arms: [RELAY, RELAY_PLAN],
				words: "Made up for this test.",
			},
			{
				id: "python-hard-bug",
				difficulty: ["hard"],
				kinds: ["bug"],
				languages: ["python", "Go"],
				arms: [RELAY_REPRO, CLAUDE],
				words: "Made up for this test too.",
			},
			...RULES.table,
		],
	};

	it("is a relay.arch the schema accepts, and a size it does not know is refused", () => {
		const arch: RelayArch = { ...ARCH, router: rules };
		expect(archProblems(arch)).toEqual([]);
		const wrong = structuredClone(arch) as unknown as { router: { table: { sizes?: string[] }[] } };
		const first = wrong.router.table[0];
		if (first) first.sizes = ["huge"];
		expect(archProblems(wrong).length).toBeGreaterThan(0);
	});

	it("takes the first row that matches, the language without regard to case, and none that names what is not known", () => {
		const row = (taskProfile: TaskProfile) => matchingRow(rules, taskProfile)?.id;
		expect(row(profile("bug", "hard", { language: "Python", size: "large" }))).toBe("large-hard");
		expect(row(profile("bug", "hard", { language: "Python", size: "medium" }))).toBe("python-hard-bug");
		expect(row(profile("bug", "hard", { language: "go" }))).toBe("python-hard-bug");
		expect(row(profile("bug", "hard", { language: "Rust", size: "medium" }))).toBe("hard-bug");
		// A row that names a language or a size never matches a task whose repository's is not known.
		expect(row(profile("bug", "hard"))).toBe("hard-bug");
		expect(row(profile("feature", "hard", { language: "Python" }))).toBe("hard");
		expect(row(profile("feature", "easy", { language: "Python", size: "large" }))).toBe("easy");
	});

	it("says in the plan which repositories the row was for", () => {
		const large = plan(
			undefined,
			profile("feature", "hard", { language: "TypeScript", size: "large" }),
			ALL_USABLE,
			rules,
		);
		expect(large.arms.map((arm) => [arm.harness, arm.strategy])).toEqual([
			["relay", "direct"],
			["relay", "plan-first"],
		]);
		expect(large.reason).toMatch(
			/^A hard feature in a large repository: two Relay attempts at once, one working straight at it and one planning first\. Made up for this test\./u,
		);
		const python = plan(undefined, profile("bug", "hard", { language: "Python", size: "small" }), ALL_USABLE, rules);
		expect(python.reason).toMatch(/^A hard bug fix in a Python repository: two attempts at once/u);
		// Relay's own table names no language or size, so its words are as before.
		const plain = plan(undefined, profile("bug", "hard", { language: "Python", size: "large" }));
		expect(plain.reason).toMatch(
			/^A hard bug fix: two attempts at once, Claude Code and Codex\. Two agents race, codex and claude, each signed in as you:/u,
		);
		expect(RULES.table.every((each) => each.languages === undefined && each.sizes === undefined)).toBe(true);
	});

	it("says the words for every repository", () => {
		expect(repositoryWords({ language: "Python", size: "medium" })).toBe("medium-sized Python repositories");
		expect(repositoryWords({ size: "large" }, "one")).toBe("a large repository");
		expect(repositoryWords({ language: "Elixir" }, "one")).toBe("an Elixir repository");
		expect(repositoryWords({ language: "R" }, "one")).toBe("an R repository");
	});
});

describe("the outcome lines carry the repository's language and size (D-101, amended)", () => {
	function attempt(id: string, harness: HarnessId): FinishedAttempt {
		return {
			arm: { id, harness, model: "default", strategy: "direct", budgetUsd: 4, where: "local" },
			worktree: `/tmp/${id}`,
			baseCommit: "a".repeat(40),
			diff: "diff",
			steps: [],
			costUsd: 1,
			durationMs: 1000,
			ending: "finished",
		};
	}
	const pick: PickResult = {
		picked: "a1",
		checks: { a1: [{ name: "npm test", kind: "project", passed: true, detail: "ok" }] },
		repaired: false,
		reason: "a1 passed",
		costUsd: 0,
	};

	it("writes the main language and the size on every arm's line, and nothing when they are not known", async () => {
		const record = createRecordOutcomes({ agentDir, now: () => NOW });
		await record(
			metaTask(),
			{
				...profile("bug", "hard"),
				languages: ["Python", "Shell"],
				repoSize: { bucket: "large", files: 3000, lines: 9 },
			},
			[attempt("a1", "relay"), attempt("a2", "claude-code")],
			pick,
		);
		await record(metaTask({ id: "t0002" }), profile("bug", "hard"), [attempt("a1", "relay")], pick);
		const written = readFileSync(outcomesPath(queueDir), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(written.map((line) => [line.taskId, line.armId, line.language, line.repoSize])).toEqual([
			["t0001", "a1", "Python", "large"],
			["t0001", "a2", "Python", "large"],
			["t0002", "a1", undefined, undefined],
		]);
		expect(Object.keys(written[2] ?? {})).not.toContain("language");
		expect(readOutcomes(queueDir).filter((line) => line.language === "Python")).toHaveLength(2);
	});

	it("reads them on an imported benchmark line when present, and says why a wrong one is left out", () => {
		const [good] = runs([RELAY], 1, 1, { language: "python", size: "small", project: "bench/x" });
		const [plain] = runs([RELAY], 1, 1, { project: "bench/x" });
		expect(parseArmOutcome(good)).toMatchObject({ language: "python", repoSize: "small" });
		expect(parseArmOutcome(plain)).not.toHaveProperty("language");
		expect(parseArmOutcome({ ...good, repoSize: "huge" })).toBe("repoSize is not one of small, medium, large");
		expect(parseArmOutcome({ ...good, language: "" })).toBe(
			"language is not a language's name (at most 40 characters)",
		);
		expect(parseArmOutcome({ ...good, language: 7 })).toBe(
			"language is not a language's name (at most 40 characters)",
		);
		expect(parseOutcomeFeatures({ language: " Go " })).toEqual({ language: "Go" });
		const text = [good, plain, { ...good, taskId: "t9999", repoSize: "huge" }].map((line) => JSON.stringify(line));
		const imported = importSharedOutcomes(agentDir, text.join("\n"));
		expect(imported).toEqual({
			added: 2,
			already: 0,
			problems: ["line 3: repoSize is not one of small, medium, large"],
		});
		expect(readSharedOutcomes(agentDir).map((line) => [line.language, line.repoSize])).toEqual([
			["python", "small"],
			[undefined, undefined],
		]);
	});
});

describe("learning by the language and size, and falling back to the coarser group (D-101, amended)", () => {
	const ONE = armSetKey([RELAY]);

	it("keeps the finer groups beside each kind and difficulty, from the runs that say them", () => {
		const built = table(runs([RELAY], 6, 6, { language: "Python", size: "medium" }), runs([RELAY], 4, 4));
		expect(built.cells).toHaveLength(1);
		expect(built.cells[0]?.sets[0]?.sample).toBe(7);
		expect(built.groups?.map((group) => [group.language, group.size, group.sets[0]?.sample, group.best])).toEqual([
			["Python", "medium", 6, ONE],
			["Python", undefined, 6, ONE],
			[undefined, "medium", 6, ONE],
		]);
		// A table of runs that never said them has no finer groups, as a table from before them.
		expect(table(runs([RELAY], 6, 6)).groups).toBeUndefined();
	});

	it("chooses from the finest group with results enough, which can differ from all of them together", () => {
		// Benchmark runs: in medium Python repositories two attempts proved best; in large Go ones Relay alone did.
		const shared = [
			...runs([RELAY, CLAUDE], 24, 22, { language: "python", size: "medium", project: "bench/b" }),
			...runs([RELAY], 40, 36, { language: "Go", size: "large", project: "bench/b" }),
		];
		const built = table([], shared);
		const coarse = chooseFromGroups(
			built,
			{ kind: "bug", difficulty: "hard", features: {} },
			{ minSamples: MIN, minGain: RULES.minGain },
		);
		expect(coarse.set?.key).toBe(ONE);

		const python = plan(built, profile("bug", "hard", { language: "Python", size: "medium" }));
		expect(python.arms.map((arm) => arm.harness)).toEqual(["relay", "claude-code"]);
		expect(python.reason).toContain(
			"A hard bug fix: two attempts at once, Relay and Claude Code. Learned from hard bug fixes in medium-sized Python repositories. In Relay's benchmark runs, that gave a proven result 22 of 24 times, for about $2.00 a task: the best of what fits this task's budget.",
		);
		const go = plan(built, profile("bug", "hard", { language: "Go", size: "large" }));
		expect(go.arms.map((arm) => arm.harness)).toEqual(["relay"]);
		expect(go.reason).toContain("Learned from hard bug fixes in large Go repositories.");
	});

	it("falls back to the language, then every task of the kind and difficulty, below selfModel.minSamples, and says so", () => {
		const shared = [
			// 8 benchmark runs in medium Python repositories weigh 2 here; with the large ones, Python has 6.
			...runs([RELAY, CLAUDE], 8, 8, { language: "Python", size: "medium", project: "bench/b" }),
			...runs([RELAY, CLAUDE], 16, 13, { language: "Python", size: "large", project: "bench/b" }),
			...runs([RELAY], 40, 36, { language: "Go", size: "large", project: "bench/b" }),
		];
		const built = table([], shared);
		const python = plan(built, profile("bug", "hard", { language: "Python", size: "medium" }));
		expect(python.arms.map((arm) => arm.harness)).toEqual(["relay", "claude-code"]);
		expect(python.reason).toContain(
			"Learned from hard bug fixes in Python repositories (too few have run in medium-sized Python repositories to choose by: at most 2 of the 5 it takes).",
		);

		const rust = plan(built, profile("bug", "hard", { language: "Rust", size: "medium" }));
		expect(rust.arms.map((arm) => arm.harness)).toEqual(["relay"]);
		expect(rust.reason).toContain(
			"Learned from every hard bug fix here (too few have run in medium-sized Rust repositories, in Rust repositories or in medium-sized repositories to choose by: at most 2 of the 5 it takes).",
		);
		expect(
			chooseFromGroups(
				built,
				{ kind: "bug", difficulty: "hard", features: { language: "Rust", size: "medium" } },
				{ minSamples: MIN, minGain: RULES.minGain },
			).passed.map((each) => [each.group, each.why, each.most]),
		).toEqual([
			["language-and-size", "few", 0],
			["language", "few", 0],
			["size", "few", 2],
		]);
	});

	it("falls back when what the finer group chose cannot be used for this task", () => {
		const shared = [
			...runs([RELAY, CLAUDE], 24, 22, { language: "Python", size: "medium", project: "bench/b" }),
			...runs([RELAY], 40, 36, { language: "Go", size: "large", project: "bench/b" }),
		];
		const python = plan(table([], shared), profile("bug", "hard", { language: "Python", size: "medium" }), NO_CLAUDE);
		expect(python.arms.map((arm) => arm.harness)).toEqual(["relay"]);
		expect(python.reason).toContain(
			"Learned from every hard bug fix here (what did best in medium-sized Python repositories, in Python repositories or in medium-sized repositories does not fit this task).",
		);
	});

	it("counts this repository's own runs in its groups, and learns as before when the language and size are not known", () => {
		const local = runs([RELAY], 5, 5, { language: "TypeScript", size: "small" });
		const built = table(local);
		const own = plan(built, profile("bug", "hard", { language: "TypeScript", size: "small" }));
		expect(own.reason).toContain(
			"Learned from hard bug fixes in small TypeScript repositories. Here, that gave a proven result 5 of 5 times",
		);
		const unknown = plan(built, profile("bug", "hard"));
		expect(unknown.reason).toMatch(
			/^A hard bug fix: one Relay attempt\. Here, that gave a proven result 5 of 5 times, for about \$1\.00 a task/u,
		);
		expect(unknown.reason).not.toContain("Learned from");
		// A table from before the finer groups is read as it was: the kind and difficulty alone.
		const before: RouterTable = { ...built, groups: undefined };
		const old = plan(before, profile("bug", "hard", { language: "TypeScript", size: "small" }));
		expect(old.arms.map((arm) => arm.harness)).toEqual(["relay"]);
		expect(old.reason).toContain(
			"Learned from every hard bug fix here (too few have run in small TypeScript repositories",
		);
	});
});

describe("relay arch and relay router say it (D-101, amended)", () => {
	it("prints the size edges in relay arch", () => {
		const text = describeArch(ARCH, "test").join("\n");
		expect(text).toContain(
			"A repository is medium from 100 files or 10,000 lines, large from 2,000 files or 200,000 lines, vendored and generated folders left out.",
		);
		expect(ARCH.queue.rules.find((rule) => rule.id === "router-groups")?.code.symbol).toBe("chooseFromGroups");
	});

	it("shows the groups learned by language and size in relay router", async () => {
		const repo = makeRepo({ "README.md": "# app\n" }, "app").repo;
		const identity = await resolveRepoIdentity(repo);
		const dir = queueDirFor(join(agentDir, "supervisor"), identity);
		const bench = join(root, "bench.jsonl");
		writeFileSync(
			bench,
			`${runs([RELAY, CLAUDE], 24, 22, { language: "Python", size: "medium", project: "bench/b" })
				.map((line) => JSON.stringify(line))
				.join("\n")}\n`,
		);
		const out: string[] = [];
		const options = {
			agentDir,
			cwd: repo,
			print: (line: string) => out.push(line),
			now: NOW,
			probe: async () => ({ installed: true, signedIn: true }),
			env: {},
		};
		expect(await runRouterCommand(["learn", "--import", bench], options)).toBe(0);
		expect(readRouterTable(dir)?.groups?.map((group) => group.best)).toEqual([TWO_KEY, TWO_KEY, TWO_KEY]);
		out.length = 0;
		expect(await runRouterCommand([], options)).toBe(0);
		expect(out).toContain("By the repository's language and size, which the router asks first:");
		expect(out).toContain(
			"  hard bug fixes in medium-sized Python repositories: two attempts at once, Relay and Claude Code (22 of 24 in Relay's benchmark runs; about $2.00 a task)",
		);
		expect(out).toContain(
			"  hard bug fixes in Python repositories: two attempts at once, Relay and Claude Code (22 of 24 in Relay's benchmark runs; about $2.00 a task)",
		);
	});
});
