/**
 * The router that learns (D-101): the arm outcome store and its fill-in from the client model's watch, the starting
 * table, the learned choice with and without enough results, budget limits, the import of benchmark results and its
 * weight, the weekly rebuild, and the weekly note with its show-once rule. Scratch folders, fake harness probes and a
 * fake clock only: no model, no GitHub, no `claude` is run.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { queueDirFor, resolveRepoIdentity } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { COMMAND_SPECS, PUBLIC_COMMAND_NAMES, ROUTER_COMMAND_SPECS } from "../src/cli/command-registry.js";
import { runRouterCommand } from "../src/cli/router-command.js";
import { VERSION } from "../src/config.js";
import { relayArch } from "../src/core/arch/arch.js";
import { RELAY_ARCH } from "../src/core/arch/relay-arch.generated.js";
import type { RelayArch } from "../src/core/arch/schema.js";
import { describeArch } from "../src/core/arch/words.js";
import type { ClientPullOutcome } from "../src/core/client/model.js";
import {
	examWinners,
	type HarnessProbe,
	harnessUsability,
	readAllowedHarnesses,
	setHarnessAllowed,
	type Usability,
} from "../src/core/meta/router/harnesses.js";
import {
	type ArmSetStats,
	buildRouterTable,
	chooseArmSet,
	learnRepository,
	readRouterTable,
	routerTablePath,
	runsOf,
	runValue,
} from "../src/core/meta/router/learn.js";
import {
	lessonsLetIn,
	makeWeeklyNote,
	notesPath,
	noteText,
	takeLearnedNote,
	takeNoteFor,
} from "../src/core/meta/router/note.js";
import { createRoute, planRoute, routerParts, standInRoute } from "../src/core/meta/router/route.js";
import { learnTheWeek, routerScheduleStore, startRouterLearning } from "../src/core/meta/router/schedule.js";
import {
	createRecordOutcomes,
	fillPullRequestOutcomes,
	finalPullOutcome,
	importSharedOutcomes,
	outcomesPath,
	parseArmOutcome,
	readOutcomes,
	readSharedOutcomes,
	repositoryDir,
	sharedOutcomesPath,
} from "../src/core/meta/router/store.js";
import { META_ROUTER_DEFAULT, metaRouterEnabled } from "../src/core/meta/router/switch.js";
import { armSetKey, routerRules, setWords } from "../src/core/meta/router/table.js";
import type {
	ArmOutcome,
	ArmSpec,
	FinishedAttempt,
	HarnessId,
	MetaTask,
	PickResult,
	TaskDifficulty,
	TaskKind,
	TaskProfile,
} from "../src/core/meta/types.js";

const NOW = Date.parse("2026-10-26T06:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const PROJECT = "acme/app";

let root: string;
let agentDir: string;
let queueDir: string;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "meta-router-")));
	agentDir = join(root, "agent");
	queueDir = repositoryDir(agentDir, PROJECT);
	mkdirSync(queueDir, { recursive: true });
});

afterEach(() => {
	rmSync(root, { recursive: true, force: true });
});

const ARCH = relayArch();
const RULES = routerRules(ARCH);
const MIN = ARCH.selfModel.minSamples;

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

function profile(kind: TaskKind, difficulty: TaskDifficulty, overrides: Partial<TaskProfile> = {}): TaskProfile {
	return {
		kind,
		difficulty,
		runnable: { ok: true, checks: ["npm test"], snapshotId: "snap_1" },
		reason: "made up",
		...overrides,
	};
}

const ALL_USABLE: Record<HarnessId, Usability> = {
	relay: { usable: true, why: "Relay is always here" },
	"claude-code": { usable: true, why: "Claude Code is installed and signed in here" },
	codex: { usable: true, why: "Codex is installed and signed in here" },
};
/** Neither Claude Code nor Codex can be used: only Relay's own arm. */
const NO_CLAUDE: Record<HarnessId, Usability> = {
	...ALL_USABLE,
	"claude-code": { usable: false, why: "Claude Code is not installed here" },
	codex: { usable: false, why: "Codex is not installed here" },
};
/** Claude Code can be used, Codex cannot. */
const CLAUDE_ONLY: Record<HarnessId, Usability> = {
	...ALL_USABLE,
	codex: { usable: false, why: "Codex is not installed here" },
};
/** Codex can be used, Claude Code cannot. */
const CODEX_ONLY: Record<HarnessId, Usability> = {
	...ALL_USABLE,
	"claude-code": { usable: false, why: "Claude Code is not signed in here" },
};

type Arm = { harness: HarnessId; strategy: ArmSpec["strategy"] };
const RELAY: Arm = { harness: "relay", strategy: "direct" };
const RELAY_REPRO: Arm = { harness: "relay", strategy: "reproduce-first" };
const CLAUDE: Arm = { harness: "claude-code", strategy: "direct" };

let runSeq = 0;
/**
 * The outcome lines of one run: `arms` worked one task of `kind`/`difficulty`, the first arm picked and verified
 * when `proven`, each arm costing `usd`.
 */
function run(
	arms: readonly Arm[],
	options: {
		kind?: TaskKind;
		difficulty?: TaskDifficulty;
		proven?: boolean;
		usd?: number;
		project?: string;
		pullRequest?: ArmOutcome["pullRequest"];
		at?: number;
	} = {},
): ArmOutcome[] {
	runSeq += 1;
	const at = new Date(options.at ?? NOW - DAY + runSeq * 1000).toISOString();
	return arms.map((arm, index) => ({
		at,
		projectKey: options.project ?? PROJECT,
		taskId: `t${String(runSeq).padStart(4, "0")}`,
		kind: options.kind ?? "bug",
		difficulty: options.difficulty ?? "hard",
		arm: { ...arm, model: "default", budgetUsd: 4, where: "local" },
		ending: "finished",
		verified: Boolean(options.proven) && index === 0,
		picked: Boolean(options.proven) && index === 0,
		...(options.pullRequest && index === 0 ? { pullRequest: options.pullRequest } : {}),
		costUsd: options.usd ?? 1,
		durationMs: 60_000,
		armId: `a${index + 1}`,
	}));
}

/** `count` runs of `arms`, the first `proven` of them proven. */
function runs(
	arms: readonly Arm[],
	count: number,
	proven: number,
	options: Omit<Parameters<typeof run>[1], "proven"> = {},
): ArmOutcome[] {
	return Array.from({ length: count }, (_, index) => run(arms, { ...options, proven: index < proven })).flat();
}

function writeOutcomes(outcomes: readonly ArmOutcome[]): void {
	mkdirSync(join(queueDir, "meta"), { recursive: true });
	writeFileSync(outcomesPath(queueDir), `${outcomes.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

function table(local: readonly ArmOutcome[], shared: readonly ArmOutcome[] = [], arch: RelayArch = ARCH) {
	return buildRouterTable({ projectKey: PROJECT, local, shared, now: NOW, arch });
}

function cellSets(local: readonly ArmOutcome[], shared: readonly ArmOutcome[] = []): ArmSetStats[] {
	return table(local, shared).cells.find((cell) => cell.kind === "bug" && cell.difficulty === "hard")?.sets ?? [];
}

describe("the switch (D-101)", () => {
	it("is on by default with the meta-harness, off with RELAY_META=0, and reads the same yes and no words as every switch", () => {
		// Decision 10 (30 Oct 2026): the meta-harness is on unless RELAY_META=0, and the router with it. Its own default
		// is only what it is with the meta-harness off.
		expect(META_ROUTER_DEFAULT).toBe(false);
		expect(metaRouterEnabled({})).toBe(true);
		expect(metaRouterEnabled({ RELAY_META: "0" })).toBe(false);
		for (const yes of ["1", "true", "yes", "on", " ON "])
			expect(metaRouterEnabled({ RELAY_META: "0", RELAY_META_ROUTER: yes })).toBe(true);
		for (const no of ["0", "false", "no", "off"]) expect(metaRouterEnabled({ RELAY_META_ROUTER: no })).toBe(false);
	});

	it("gives the meta-harness the plain stand-ins while it is off, which record nothing", async () => {
		const parts = routerParts({ agentDir, env: { RELAY_META_ROUTER: "0" } });
		expect(parts.route).toBe(standInRoute);
		const plan = await parts.route(metaTask(), profile("bug", "hard"));
		expect(plan.arms).toEqual([
			{ id: "a1", harness: "relay", model: "default", strategy: "direct", budgetUsd: 10, where: "local" },
		]);
		expect(plan.reason).toBe("One Relay attempt with the task's whole budget of $10.00, as Relay works every task.");
		await parts.record(metaTask(), profile("bug", "hard"), [], {
			picked: null,
			checks: {},
			repaired: false,
			reason: "",
			costUsd: 0,
		});
		expect(existsSync(join(queueDir, "meta"))).toBe(false);
	});

	it("has no relay router command while it is off", async () => {
		// On by default (decision 10): the registry this file imported, with RELAY_META unset, has it.
		expect(PUBLIC_COMMAND_NAMES.has("router")).toBe(true);
		expect(COMMAND_SPECS.some((spec) => spec.path[0] === "router")).toBe(true);
		expect(ROUTER_COMMAND_SPECS.map((spec) => spec.path.join(" "))).toEqual([
			"router",
			"router learn",
			"router allow",
			"router disallow",
		]);
		const before = process.env.RELAY_META;
		const beforeRouter = process.env.RELAY_META_ROUTER;
		process.env.RELAY_META = "0";
		delete process.env.RELAY_META_ROUTER;
		try {
			vi.resetModules();
			const registry = await import("../src/cli/command-registry.js");
			expect(registry.PUBLIC_COMMAND_NAMES.has("router")).toBe(false);
			expect(registry.COMMAND_SPECS.some((spec) => spec.path[0] === "router")).toBe(false);
		} finally {
			if (before === undefined) delete process.env.RELAY_META;
			else process.env.RELAY_META = before;
			if (beforeRouter !== undefined) process.env.RELAY_META_ROUTER = beforeRouter;
			vi.resetModules();
		}
	});

	it("has relay router, with its help, while it is on", async () => {
		const before = process.env.RELAY_META_ROUTER;
		process.env.RELAY_META_ROUTER = "1";
		try {
			vi.resetModules();
			const registry = await import("../src/cli/command-registry.js");
			expect(registry.PUBLIC_COMMAND_NAMES.has("router")).toBe(true);
			expect(registry.formatTopLevelHelp({ all: true })).toContain("router");
			expect(registry.formatCommandHelp(["router", "learn"])).toContain("--import <file>");
		} finally {
			if (before === undefined) delete process.env.RELAY_META_ROUTER;
			else process.env.RELAY_META_ROUTER = before;
			vi.resetModules();
		}
	});

	it("is wired into the queue run, the background service and the chat only behind the switch", () => {
		const source = (file: string) => readFileSync(fileURLToPath(new URL(`../src/${file}`, import.meta.url)), "utf8");
		expect(source("cli/queue-command.ts")).toMatch(
			/if \(metaRouterEnabled\(\)\) \{\s+try \{\s+await settleWithin\(\s+fillPullOutcomes\(/u,
		);
		expect(source("modes/interactive/interactive-mode.ts")).toMatch(
			/if \(metaRouterEnabled\(\)\) \{\s+void takeLearnedNote\(/u,
		);
		expect(source("modes/daemon/daemon-supervisor.ts")).toContain(
			"this.routerLearning = startRouterLearning({ agentDir",
		);
		expect(source("cli/public-command.ts")).toContain('case "router":');
	});

	it("says its help in plain words", () => {
		const words = ROUTER_COMMAND_SPECS.map((spec) =>
			[spec.summary, spec.description ?? "", ...(spec.options ?? [])].join(" "),
		).join(" ");
		expect(words).not.toMatch(/\b(deciders?|worktrees?|parked|gates?|tiers?|meta-harness|arms?)\b/iu);
	});

	it("starts no weekly job in the background service while it is off", () => {
		expect(startRouterLearning({ agentDir, log: () => {}, env: { RELAY_META: "0" } })).toBeUndefined();
		expect(existsSync(join(agentDir, "meta"))).toBe(false);
	});
});

describe("the arm outcome store (D-101)", () => {
	const arm = (id: string, harness: HarnessId, strategy: ArmSpec["strategy"]): ArmSpec => ({
		id,
		harness,
		model: "default",
		strategy,
		budgetUsd: 4,
		where: "local",
	});
	const attempt = (spec: ArmSpec, costUsd: number): FinishedAttempt => ({
		arm: spec,
		worktree: `/tmp/${spec.id}`,
		baseCommit: "a".repeat(40),
		diff: "",
		steps: [],
		costUsd,
		durationMs: 1000,
		ending: "finished",
	});
	const pick: PickResult = {
		picked: "a2",
		checks: {
			a1: [{ name: "tests", kind: "project", passed: false, detail: "1 failed" }],
			a2: [
				{ name: "reproduce", kind: "reproduce", passed: true, detail: "the bug shows, then is gone" },
				{ name: "tests", kind: "project", passed: true, detail: "all pass" },
			],
		},
		repaired: false,
		reason: "a2 passed every check",
		costUsd: 0.3,
	};

	it("appends one line per arm, verified only when every check on it passed, picked only for the pick", async () => {
		const record = createRecordOutcomes({ agentDir, now: () => NOW });
		await record(
			metaTask(),
			profile("bug", "hard"),
			[attempt(arm("a1", "relay", "reproduce-first"), 1.2), attempt(arm("a2", "claude-code", "direct"), 2.5)],
			pick,
		);
		const lines = readFileSync(outcomesPath(queueDir), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(lines).toEqual([
			{
				at: new Date(NOW).toISOString(),
				projectKey: PROJECT,
				taskId: "t0001",
				kind: "bug",
				difficulty: "hard",
				arm: { harness: "relay", model: "default", strategy: "reproduce-first", budgetUsd: 4, where: "local" },
				ending: "finished",
				verified: false,
				picked: false,
				costUsd: 1.2,
				durationMs: 1000,
				armId: "a1",
				// Round 3: Relay's own version, the requirements it met and the verifier's proven rule.
				version: `relay@${VERSION}`,
				requirementsMet: 0,
				requirements: 0,
				proven: false,
			},
			{
				at: new Date(NOW).toISOString(),
				projectKey: PROJECT,
				taskId: "t0001",
				kind: "bug",
				difficulty: "hard",
				arm: { harness: "claude-code", model: "default", strategy: "direct", budgetUsd: 4, where: "local" },
				ending: "finished",
				verified: true,
				picked: true,
				costUsd: 2.5,
				durationMs: 1000,
				armId: "a2",
				requirementsMet: 0,
				requirements: 0,
				proven: true,
			},
		]);
		// An arm with no checks is not verified.
		await record(metaTask({ id: "t0002" }), profile("docs", "easy"), [attempt(arm("a1", "relay", "direct"), 0.4)], {
			...pick,
			picked: "a1",
			checks: {},
		});
		expect(readOutcomes(queueDir).at(-1)).toMatchObject({ taskId: "t0002", verified: false, picked: true });
	});

	it("fills in the pull request once its outcome is final, by appending, and reads the last line of each arm", async () => {
		const record = createRecordOutcomes({ agentDir, now: () => NOW - 20 * DAY });
		await record(
			metaTask(),
			profile("bug", "hard"),
			[attempt(arm("a1", "relay", "direct"), 1), attempt(arm("a2", "claude-code", "direct"), 2)],
			pick,
		);
		const before = readFileSync(outcomesPath(queueDir), "utf8");
		const tasks = [{ id: "t0001", pullRequest: { number: 12, url: "https://github.com/acme/app/pull/12" } }];
		const merged: ClientPullOutcome = { outcome: "merged", at: NOW - 19 * DAY, watchUntil: NOW - 5 * DAY };

		// Still watched for a revert: nothing yet.
		expect(
			fillPullRequestOutcomes({ queueDir, tasks, pulls: { 12: { ...merged, watchUntil: NOW + DAY } }, now: NOW }),
		).toEqual([]);
		expect(readFileSync(outcomesPath(queueDir), "utf8")).toBe(before);

		expect(fillPullRequestOutcomes({ queueDir, tasks, pulls: { 12: merged }, now: NOW })).toEqual([
			{ taskId: "t0001", number: 12, outcome: "merged" },
		]);
		const after = readFileSync(outcomesPath(queueDir), "utf8");
		expect(after.startsWith(before)).toBe(true);
		expect(after.trim().split("\n")).toHaveLength(4);
		const outcomes = readOutcomes(queueDir);
		expect(outcomes).toHaveLength(2);
		expect(outcomes.map((line) => [line.armId, line.pullRequest])).toEqual([
			["a1", "merged"],
			["a2", "merged"],
		]);
		// Filled once: a second pass appends nothing.
		expect(fillPullRequestOutcomes({ queueDir, tasks, pulls: { 12: merged }, now: NOW })).toEqual([]);
		expect(readFileSync(outcomesPath(queueDir), "utf8")).toBe(after);
		// A revert found later replaces it.
		fillPullRequestOutcomes({ queueDir, tasks, pulls: { 12: { ...merged, reverted: NOW - DAY } }, now: NOW });
		expect(readOutcomes(queueDir).map((line) => line.pullRequest)).toEqual(["reverted", "reverted"]);
	});

	it("reads the client model's record of a pull request as final only when it is", () => {
		expect(finalPullOutcome(undefined, NOW)).toBeUndefined();
		expect(finalPullOutcome({ outcome: "closed", at: NOW }, NOW)).toBe("closed");
		expect(finalPullOutcome({ outcome: "merged", at: NOW, watchUntil: NOW + 1 }, NOW)).toBeUndefined();
		expect(finalPullOutcome({ outcome: "merged", at: NOW, watchUntil: NOW }, NOW)).toBe("merged");
		expect(finalPullOutcome({ outcome: "edited", at: NOW, watchUntil: NOW - 1 }, NOW)).toBe("merged-after-edits");
		expect(finalPullOutcome({ outcome: "edited", at: NOW, watchUntil: NOW + 1, reverted: NOW }, NOW)).toBe(
			"reverted",
		);
	});

	it("fills in only the run that opened the pull request: the task's latest run with a pick", () => {
		writeOutcomes([
			...run([RELAY], { proven: true, at: NOW - 10 * DAY }).map((line) => ({ ...line, taskId: "t0009" })),
			...run([RELAY], { proven: false, at: NOW - 9 * DAY }).map((line) => ({ ...line, taskId: "t0009" })),
			...run([RELAY, CLAUDE], { proven: true, at: NOW - 8 * DAY }).map((line) => ({ ...line, taskId: "t0009" })),
		]);
		fillPullRequestOutcomes({
			queueDir,
			tasks: [{ id: "t0009", pullRequest: { number: 3, url: "u" } }],
			pulls: { 3: { outcome: "closed", at: NOW } },
			now: NOW,
		});
		const filled = readOutcomes(queueDir).filter((line) => line.pullRequest);
		expect(filled.map((line) => [line.at, line.arm.harness])).toEqual([
			[new Date(NOW - 8 * DAY).toISOString(), "relay"],
			[new Date(NOW - 8 * DAY).toISOString(), "claude-code"],
		]);
	});

	it("says in plain words why a line is not an arm outcome", () => {
		const good = run([RELAY])[0];
		expect(parseArmOutcome(good)).toEqual(good);
		expect(parseArmOutcome({ ...good, kind: "epic" })).toBe(
			"kind is not one of bug, feature, refactor, test, docs, chore, other",
		);
		expect(parseArmOutcome({ ...good, arm: { ...good?.arm, harness: "aider" } })).toBe(
			"arm.harness is not one of relay, claude-code, codex, or cli: and the name of a harness you declared",
		);
		expect(parseArmOutcome({ ...good, costUsd: -1 })).toBe("costUsd is not an amount");
		expect(parseArmOutcome("text")).toBe("it is not an object");
		// D-98's amendment: an arm a person's cancel or pause stopped is an outcome too.
		expect(parseArmOutcome({ ...good, ending: "cancelled" })).toMatchObject({ ending: "cancelled" });
		expect(parseArmOutcome({ ...good, ending: "paused" })).toMatchObject({ ending: "paused" });
		expect(parseArmOutcome({ ...good, ending: "gone" })).toBe(
			"ending is not one of finished, stopped-at-budget, timed-out, failed, cancelled, paused, superseded",
		);
	});

	it("counts a run a person cancelled or paused neither as a win nor as a loss (D-98's amendment)", () => {
		const stopped = (ending: "cancelled" | "paused") =>
			run([RELAY, CLAUDE]).map((line, index) => (index === 1 ? { ...line, ending } : line));
		const proven = runs([RELAY, CLAUDE], MIN, MIN);
		const withStops = [...proven, ...stopped("cancelled"), ...stopped("paused")];
		expect(runsOf(withStops)).toHaveLength(MIN);
		const cell = table(withStops).cells[0];
		const set = cell?.sets.find((each) => each.key === armSetKey([RELAY, CLAUDE]));
		// Every run that counts proved its result: the stopped ones did not drag its score down.
		expect(set?.local.runs).toBe(MIN);
		expect(set?.score).toBe(table(proven).cells[0]?.sets[0]?.score);
	});
});

describe("the starting table (D-101)", () => {
	const plan = (kind: TaskKind, difficulty: TaskDifficulty, usability = ALL_USABLE, budgetUsd = 10) =>
		planRoute({
			task: metaTask({ budgetUsd }),
			profile: profile(kind, difficulty),
			rules: RULES,
			minSamples: MIN,
			usability,
		});

	it("is relay.arch's, which the code reads", () => {
		expect(RULES).toBe(RELAY_ARCH.router);
		expect(RULES.table.map((row) => row.id)).toEqual(["easy", "medium", "hard-bug", "hard"]);
		expect(RULES.provenHarnesses.map((each) => each.harness)).toEqual(["claude-code"]);
	});

	it("is in relay arch's words", () => {
		const lines = describeArch(ARCH, "test");
		expect(lines).toContain("Router (D-101)");
		expect(lines).toContain(
			"    hard-bug: hard bug and test tasks get Codex, else Claude Code (reproduce-first) and Claude Code, else Codex (reproduce-first). Two agents race, codex and claude, each signed in as you: on hard tasks a second attempt and a good pick did better than one in Relay's tests. With one of them signed in it races itself, reproducing the bug first the second time; with neither, Relay's own agent does.",
		);
		expect(lines).toContain(
			"    easy: easy tasks get Codex, else Claude Code. One agent: codex when it is signed in here, else claude, else Relay's own. On easy tasks a second attempt added nothing in Relay's tests and doubled the cost.",
		);
		expect(lines.some((line) => line.includes("D-101 A set of arms the outcomes of tasks like it here choose"))).toBe(
			true,
		);
	});

	it("gives an easy task and a medium one one Codex arm, Claude Code without Codex, Relay without either, with the checks' share kept back", () => {
		const easy = plan("docs", "easy");
		expect(easy.arms).toEqual([
			{
				id: "a1",
				harness: "codex",
				model: "default",
				strategy: "direct",
				budgetUsd: 8,
				where: "local",
				auto: { effort: "medium" },
			},
		]);
		expect(easy.budgetUsd).toBe(10);
		expect(easy.reason).toBe(
			"An easy docs change: one Codex attempt. One agent: codex when it is signed in here, else claude, else Relay's own. On easy tasks a second attempt added nothing in Relay's tests and doubled the cost. This is Relay's starting table until 5 easy docs changes worked the same way have finished here; none have so far. It may spend up to $8.00, with $2.00 kept for checking the result. For a task this small: Codex at medium effort, unless you set a model with /model.",
		);
		expect(plan("feature", "medium").arms.map((arm) => `${arm.harness}:${arm.strategy}`)).toEqual(["codex:direct"]);
		expect(plan("docs", "easy", CODEX_ONLY).arms.map((arm) => `${arm.harness}:${arm.strategy}`)).toEqual([
			"codex:direct",
		]);
		// Codex cannot be used: Claude Code takes its place.
		const claude = plan("docs", "easy", CLAUDE_ONLY);
		expect(claude.arms.map((arm) => [arm.harness, arm.strategy, arm.budgetUsd])).toEqual([
			["claude-code", "direct", 8],
		]);
		expect(claude.reason).toContain("An easy docs change: one Claude Code attempt.");
		expect(claude.reason).toContain(
			"Codex is not installed here, so Claude Code working straight at it takes its place.",
		);
		expect(plan("feature", "medium", CLAUDE_ONLY).arms.map((arm) => `${arm.harness}:${arm.strategy}`)).toEqual([
			"claude-code:direct",
		]);
		// Neither: Relay's own arm.
		const relay = plan("docs", "easy", NO_CLAUDE);
		expect(relay.arms.map((arm) => [arm.harness, arm.strategy, arm.budgetUsd])).toEqual([["relay", "direct", 8]]);
		expect(relay.reason).toContain("An easy docs change: one Relay attempt.");
		expect(relay.reason).toContain("Codex is not installed here, so Relay working straight at it takes its place.");
		expect(plan("feature", "medium", NO_CLAUDE).arms.map((arm) => `${arm.harness}:${arm.strategy}`)).toEqual([
			"relay:direct",
		]);
	});

	it("gives a hard task two arms, Claude Code and Codex, splitting what the checks leave (decision 10)", () => {
		const hard = plan("feature", "hard");
		expect(hard.arms.map((arm) => [arm.id, arm.harness, arm.strategy, arm.budgetUsd])).toEqual([
			["a1", "claude-code", "direct", 4],
			["a2", "codex", "direct", 4],
		]);
		expect(hard.reason).toContain(
			"A hard feature: two attempts at once, Claude Code and Codex. Two agents race, codex and claude, each signed in as you: on hard tasks a second attempt and a good pick did better than one in Relay's tests.",
		);
		expect(hard.reason).toContain("Each may spend up to $4.00, with $2.00 kept for checking the results.");
		expect(hard.reason).not.toContain("takes its place");
		const bug = plan("bug", "hard");
		expect(bug.arms.map((arm) => `${arm.harness}:${arm.strategy}`)).toEqual(["claude-code:direct", "codex:direct"]);
		expect(bug.reason).toContain("A hard bug fix: two attempts at once, Claude Code and Codex.");
		// Relay's own arm is in no row (decision 10): it only takes a place neither Claude Code nor Codex can.
		for (const row of RULES.table) expect(row.arms.some((arm) => arm.harness === "relay")).toBe(false);
	});

	it("races the one that can be used against itself, going about it differently the second time (decision 10)", () => {
		const claudeBug = plan("bug", "hard", CLAUDE_ONLY);
		expect(claudeBug.arms.map((arm) => [arm.harness, arm.strategy, arm.budgetUsd])).toEqual([
			["claude-code", "direct", 4],
			["claude-code", "reproduce-first", 4],
		]);
		expect(claudeBug.reason).toContain(
			"A hard bug fix: two Claude Code attempts at once, one working straight at it and one reproducing the problem first.",
		);
		expect(claudeBug.reason).toContain(
			"Codex is not installed here, so Claude Code reproducing the problem first takes its place.",
		);
		expect(claudeBug.reason).toContain("Each may spend up to $4.00, with $2.00 kept for checking the results.");
		const codexBug = plan("bug", "hard", CODEX_ONLY);
		expect(codexBug.arms.map((arm) => `${arm.harness}:${arm.strategy}`)).toEqual([
			"codex:direct",
			"codex:reproduce-first",
		]);
		expect(codexBug.reason).toContain(
			"Claude Code is not signed in here, so Codex reproducing the problem first takes its place.",
		);
		// Other hard tasks plan first the second time.
		expect(plan("feature", "hard", CLAUDE_ONLY).arms.map((arm) => `${arm.harness}:${arm.strategy}`)).toEqual([
			"claude-code:direct",
			"claude-code:plan-first",
		]);
		const codexRefactor = plan("refactor", "hard", CODEX_ONLY);
		expect(codexRefactor.arms.map((arm) => `${arm.harness}:${arm.strategy}`)).toEqual([
			"codex:direct",
			"codex:plan-first",
		]);
		expect(codexRefactor.reason).toContain(
			"A hard refactor: two Codex attempts at once, one working straight at it and one planning first.",
		);
		// Easy and medium tasks never get a second arm.
		expect(plan("feature", "medium", CLAUDE_ONLY).arms).toHaveLength(1);
	});

	it("gives a hard task two Relay arms that go about it differently when neither Claude Code nor Codex can be used", () => {
		const refactor = plan("refactor", "hard", NO_CLAUDE);
		expect(refactor.arms.map((arm) => `${arm.harness}:${arm.strategy}`)).toEqual([
			"relay:direct",
			"relay:plan-first",
		]);
		expect(refactor.reason).toContain(
			"A hard refactor: two Relay attempts at once, one working straight at it and one planning first.",
		);
		expect(refactor.reason).toContain(
			"Codex is not installed here, so Relay working straight at it takes its place.",
		);
		expect(refactor.reason).toContain("Claude Code is not installed here, so Relay planning first takes its place.");
		// A hard bug fix: the second Relay arm goes about it the row's other way (`distinctRelay` in route.ts),
		// reproducing the bug first.
		const bug = plan("bug", "hard", NO_CLAUDE);
		expect(bug.arms.map((arm) => `${arm.harness}:${arm.strategy}`)).toEqual([
			"relay:direct",
			"relay:reproduce-first",
		]);
		expect(bug.reason).toContain("Relay reproducing the problem first takes its place.");
		expect(bug.reason).toContain("Each may spend up to $4.00, with $2.00 kept for checking the results.");
	});

	it("never spends more than the task's budget, and drops the second arm when the budget is too small for it", () => {
		for (const budgetUsd of [0.6, 1, 1.24, 1.26, 3, 10, 37.37]) {
			const { arms, budgetUsd: total } = plan("bug", "hard", ALL_USABLE, budgetUsd);
			expect(total).toBe(budgetUsd);
			const spent = arms.reduce((sum, arm) => sum + arm.budgetUsd, 0);
			expect(spent).toBeLessThanOrEqual(budgetUsd);
			expect(spent).toBeLessThanOrEqual(budgetUsd * (1 - RULES.verifierShare) + 0.01);
		}
		const small = plan("bug", "hard", ALL_USABLE, 1);
		expect(small.arms.map((arm) => [arm.harness, arm.budgetUsd])).toEqual([["codex", 0.8]]);
		expect(small.reason).toContain(
			"The budget leaves less than $0.50 an attempt for more, so the extra attempt is left out.",
		);
		// Both fit at $1.25: $0.50 each.
		expect(plan("bug", "hard", ALL_USABLE, 1.25).arms.map((arm) => [arm.harness, arm.budgetUsd])).toEqual([
			["claude-code", 0.5],
			["codex", 0.5],
		]);
		expect(small.reason).not.toContain("takes its place");
		const none = plan("bug", "hard", ALL_USABLE, 0);
		expect(none.arms.map((arm) => [arm.harness, arm.budgetUsd])).toEqual([["relay", 0]]);
		expect(none.budgetUsd).toBe(0);
		expect(none.reason).toBe(
			"A hard bug fix: one Relay attempt. The task has no budget to split, so it stops as soon as it would spend anything.",
		);
	});

	it("puts Relay's arms in E2B only when the run may and the repository has a runnable snapshot", () => {
		// Relay's arms only work a task when neither Claude Code nor Codex can be used (decision 10).
		const base = { task: metaTask(), rules: RULES, minSamples: MIN, usability: NO_CLAUDE };
		expect(planRoute({ ...base, profile: profile("bug", "hard"), e2b: true }).arms.map((arm) => arm.where)).toEqual([
			"e2b",
			"e2b",
		]);
		expect(
			planRoute({
				...base,
				profile: profile("bug", "hard", { runnable: { ok: false, checks: [] } }),
				e2b: true,
			}).arms.map((arm) => arm.where),
		).toEqual(["local", "local"]);
		expect(planRoute({ ...base, profile: profile("bug", "hard") }).arms.map((arm) => arm.where)).toEqual([
			"local",
			"local",
		]);
		// Claude Code and Codex run on the person's own install and login, so on this machine, even with E2B.
		expect(
			planRoute({ ...base, usability: ALL_USABLE, profile: profile("bug", "hard"), e2b: true }).arms.map(
				(arm) => `${arm.harness}:${arm.where}`,
			),
		).toEqual(["claude-code:local", "codex:local"]);
	});
});

describe("the learned choice (D-101)", () => {
	const learnedPlan = (
		local: readonly ArmOutcome[],
		options: { usability?: Record<HarnessId, Usability>; budgetUsd?: number; shared?: ArmOutcome[] } = {},
	) =>
		planRoute({
			task: metaTask({ budgetUsd: options.budgetUsd ?? 10 }),
			profile: profile("bug", "hard"),
			rules: RULES,
			minSamples: MIN,
			table: table(local, options.shared ?? []),
			usability: options.usability ?? ALL_USABLE,
		});

	it("lets the starting table stand below the minimum number of results", () => {
		const few = [...runs([RELAY], MIN - 1, MIN - 1, { usd: 0.5 }), ...runs([RELAY_REPRO, CLAUDE], 3, 1)];
		const plan = learnedPlan(few);
		expect(plan.arms.map((arm) => `${arm.harness}:${arm.strategy}`)).toEqual(["claude-code:direct", "codex:direct"]);
		expect(plan.reason).toContain(
			`This is Relay's starting table until ${MIN} hard bug fixes worked the same way have finished here; ${MIN - 1} have so far.`,
		);
		expect(table(few).cells[0]?.best).toBeUndefined();
	});

	it("chooses the set of arms that proved the most here once it has enough results", () => {
		const local = [...runs([RELAY], 6, 2, { usd: 1 }), ...runs([RELAY, CLAUDE], 6, 5, { usd: 1.5 })];
		const plan = learnedPlan(local);
		expect(plan.arms.map((arm) => `${arm.harness}:${arm.strategy}`)).toEqual(["relay:direct", "claude-code:direct"]);
		expect(plan.reason).toContain(
			"A hard bug fix: two attempts at once, Relay and Claude Code. Here, that gave a proven result 5 of 6 times, for about $3.00 a task: the best of what fits this task's budget.",
		);
		expect(table(local).cells[0]?.best).toBe(armSetKey([RELAY, CLAUDE]));
	});

	it("chooses one arm on easy tasks where a second added nothing and cost twice as much", () => {
		const local = [
			...runs([RELAY], 8, 7, { difficulty: "easy", kind: "docs", usd: 0.4 }),
			...runs([RELAY, CLAUDE], 8, 7, { difficulty: "easy", kind: "docs", usd: 0.8 }),
		];
		const plan = planRoute({
			task: metaTask(),
			profile: profile("docs", "easy"),
			rules: RULES,
			minSamples: MIN,
			table: table(local),
			usability: ALL_USABLE,
		});
		expect(plan.arms.map((arm) => arm.harness)).toEqual(["relay"]);
		expect(plan.reason).toContain("Here, that gave a proven result 7 of 8 times, for about $0.40 a task");
	});

	it("spends on a dearer set only when it did at least router.minGain better", () => {
		const sets = (cheapProven: number, dearProven: number) =>
			cellSets([
				...runs([RELAY], 20, cheapProven, { usd: 1 }),
				...runs([RELAY, CLAUDE], 20, dearProven, { usd: 2 }),
			]);
		const choose = (cheap: number, dear: number) =>
			chooseArmSet(sets(cheap, dear), { minSamples: MIN, minGain: RULES.minGain })?.key;
		expect(RULES.minGain).toBe(0.05);
		expect(choose(10, 10)).toBe(armSetKey([RELAY]));
		expect(choose(10, 11)).toBe(armSetKey([RELAY, CLAUDE])); // 0.55 against 0.5: just enough
		expect(choose(12, 12)).toBe(armSetKey([RELAY]));
		expect(choose(4, 16)).toBe(armSetKey([RELAY, CLAUDE]));
	});

	it("counts a merged pull request for more and a reverted one against", () => {
		expect(runValue({ proven: false }, RULES.values)).toBe(0);
		expect(runValue({ proven: true }, RULES.values)).toBe(1);
		expect(runValue({ proven: true, pullRequest: "merged" }, RULES.values)).toBe(1.5);
		expect(runValue({ proven: true, pullRequest: "merged-after-edits" }, RULES.values)).toBe(1.25);
		expect(runValue({ proven: true, pullRequest: "closed" }, RULES.values)).toBe(0.5);
		expect(runValue({ proven: true, pullRequest: "reverted" }, RULES.values)).toBe(-1);
		// The same proven count, but one set's pull requests were merged and the other's reverted.
		const local = [
			...runs([RELAY], 6, 6, { usd: 1, pullRequest: "reverted" }),
			...runs([RELAY, CLAUDE], 6, 6, { usd: 2, pullRequest: "merged" }),
		];
		const best = chooseArmSet(cellSets(local), { minSamples: MIN, minGain: RULES.minGain });
		expect(best?.key).toBe(armSetKey([RELAY, CLAUDE]));
		expect(best?.local).toMatchObject({ runs: 6, proven: 6, merged: 6, reverted: 0 });
		expect(cellSets(local).find((set) => set.key === "relay:direct")?.score).toBe(-1);
	});

	it("never chooses a set that costs more than the task's budget leaves for its arms", () => {
		const local = [...runs([RELAY], 6, 2, { usd: 1 }), ...runs([RELAY, CLAUDE], 6, 6, { usd: 5 })];
		const plan = learnedPlan(local, { budgetUsd: 4 });
		expect(plan.arms.map((arm) => arm.harness)).toEqual(["relay"]);
		expect(plan.arms[0]?.budgetUsd).toBe(3.2);
		expect(plan.reason).toContain(
			"Relay and Claude Code together did better here, but cost more than this task's budget allows.",
		);
		// Nothing that did well enough fits: the starting table stands, and says why.
		const only = learnedPlan(runs([RELAY, CLAUDE], 6, 6, { usd: 5 }), { budgetUsd: 4 });
		expect(only.reason).toContain(
			"This is Relay's starting table: what did best here costs more than the $3.20 this task has for its attempts.",
		);
	});

	it("passes over a set whose harness cannot be used now, and says so", () => {
		const local = [...runs([RELAY], 6, 2, { usd: 1 }), ...runs([RELAY, CLAUDE], 6, 6, { usd: 2 })];
		const plan = learnedPlan(local, { usability: NO_CLAUDE });
		expect(plan.arms.map((arm) => `${arm.harness}:${arm.strategy}`)).toEqual(["relay:direct"]);
		expect(plan.reason).toContain(
			"Relay and Claude Code together did better here, but Claude Code is not installed here.",
		);
		const only = learnedPlan(runs([RELAY, CLAUDE], 6, 6), { usability: NO_CLAUDE });
		expect(only.arms.map((arm) => `${arm.harness}:${arm.strategy}`)).toEqual([
			"relay:direct",
			"relay:reproduce-first",
		]);
		expect(only.reason).toContain(
			"This is Relay's starting table: what did best here needs Claude Code, and Claude Code is not installed here.",
		);
	});

	it("learns per kind and difficulty, and only from this repository's own lines", () => {
		const local = [
			...runs([RELAY, CLAUDE], 6, 6, { kind: "feature" }),
			...runs([RELAY, CLAUDE], 6, 6, { project: "other/repo" }),
		];
		const built = table(local);
		expect(built.runs).toEqual({ local: 6, shared: 0 });
		expect(built.cells.map((cell) => `${cell.kind}/${cell.difficulty}`)).toEqual(["feature/hard"]);
	});
});

describe("benchmark results, imported (D-101)", () => {
	it("imports every line that is an arm outcome once, and says why the others were left out", () => {
		const lines = runs([RELAY, CLAUDE], 2, 2, { project: "bench/terminal-bench" });
		const text = [
			...lines.map((line) => JSON.stringify(line)),
			"not json",
			JSON.stringify({ ...lines[0], kind: "epic" }),
			"",
		].join("\n");
		expect(importSharedOutcomes(agentDir, text)).toEqual({
			added: 4,
			already: 0,
			problems: [
				"line 5: it is not JSON",
				"line 6: kind is not one of bug, feature, refactor, test, docs, chore, other",
			],
		});
		expect(importSharedOutcomes(agentDir, text)).toMatchObject({ added: 0, already: 4 });
		expect(readSharedOutcomes(agentDir)).toHaveLength(4);
		expect(existsSync(sharedOutcomesPath(agentDir))).toBe(true);
	});

	it("counts an imported result for router.sharedWeight of one from this repository", () => {
		expect(RULES.sharedWeight).toBe(0.25);
		const shared = runs([RELAY, CLAUDE], 8, 8, { project: "bench/terminal-bench", usd: 2 });
		const local = runs([RELAY, CLAUDE], 3, 0, { usd: 4 });
		const set = cellSets(local, shared).find((each) => each.key === armSetKey([RELAY, CLAUDE]));
		expect(set?.local).toMatchObject({ runs: 3, proven: 0 });
		expect(set?.shared).toMatchObject({ runs: 8, proven: 8 });
		expect(set?.sample).toBe(5);
		// (0 * 3 + 1 * 8 * 0.25) / 5, and (8 * 3 + 4 * 8 * 0.25) / 5: a run of two arms costs both arms' spend.
		expect(set?.score).toBe(0.4);
		expect(set?.costUsd).toBe(6.4);
	});

	it("needs four times as many imported results as local ones to reach the minimum", () => {
		const choose = (count: number) =>
			chooseArmSet(cellSets([], runs([RELAY, CLAUDE], count, count, { project: "bench/x" })), {
				minSamples: MIN,
				minGain: RULES.minGain,
			})?.key;
		expect(choose(MIN * 4 - 1)).toBeUndefined();
		expect(choose(MIN * 4)).toBe(armSetKey([RELAY, CLAUDE]));
		const plan = planRoute({
			task: metaTask(),
			profile: profile("bug", "hard"),
			rules: RULES,
			minSamples: MIN,
			table: table([], runs([RELAY, CLAUDE], 20, 18, { project: "bench/x", usd: 2 })),
			usability: ALL_USABLE,
		});
		expect(plan.reason).toContain(
			"In Relay's benchmark runs, that gave a proven result 18 of 20 times, for about $4.00 a task",
		);
	});

	it("weighs local results over imported ones when they disagree", () => {
		const shared = [
			...runs([RELAY], 20, 18, { project: "bench/x", usd: 1 }),
			...runs([RELAY, CLAUDE], 20, 10, { project: "bench/x", usd: 2 }),
		];
		const local = [...runs([RELAY], 8, 1, { usd: 1 }), ...runs([RELAY, CLAUDE], 8, 7, { usd: 2 })];
		expect(chooseArmSet(cellSets([], shared), { minSamples: MIN, minGain: RULES.minGain })?.key).toBe("relay:direct");
		expect(chooseArmSet(cellSets(local, shared), { minSamples: MIN, minGain: RULES.minGain })?.key).toBe(
			armSetKey([RELAY, CLAUDE]),
		);
	});
});

describe("which harnesses may be used (D-101)", () => {
	const probe = (state: Partial<Record<HarnessId, { installed: boolean; signedIn: boolean }>>) => {
		const asked: string[] = [];
		const fake: HarnessProbe = async (harness) => {
			asked.push(harness);
			return state[harness] ?? { installed: false, signedIn: false };
		};
		return { fake, asked };
	};

	it("uses Claude Code, proven on Relay's exam, when it is installed and signed in with a Claude account", async () => {
		const { fake, asked } = probe({
			"claude-code": { installed: true, signedIn: true },
			codex: { installed: true, signedIn: true },
		});
		const usability = await harnessUsability({
			probe: fake,
			proven: new Set<HarnessId>(["claude-code"]),
			allowed: new Set<HarnessId>(),
			allowCommand: "relay router allow",
		});
		expect(usability["claude-code"]).toEqual({ usable: true, why: "Claude Code is installed and signed in here" });
		// Codex has not won on the exam and nobody allowed it: it is not even looked for.
		expect(usability.codex).toEqual({
			usable: false,
			why: "Codex has not won on Relay's exam and you have not allowed it (relay router allow codex)",
		});
		expect(asked).toEqual(["claude-code"]);
	});

	it("says why a harness cannot be used: not installed, or not signed in", async () => {
		const { fake } = probe({
			"claude-code": { installed: true, signedIn: false },
			codex: { installed: false, signedIn: false },
		});
		const usability = await harnessUsability({
			probe: fake,
			proven: new Set<HarnessId>(["claude-code", "codex"]),
			allowed: new Set<HarnessId>(),
			allowCommand: "relay router allow",
		});
		expect(usability["claude-code"].why).toBe("Claude Code is not signed in with a Claude account here");
		expect(usability.codex.why).toBe("Codex is not installed here");
	});

	it("lets a new harness in once the person allows it, or once imported results show it winning", async () => {
		expect([...setHarnessAllowed(agentDir, "codex", true)]).toEqual(["codex"]);
		expect([...readAllowedHarnesses(agentDir)]).toEqual(["codex"]);
		const { fake } = probe({ codex: { installed: true, signedIn: true } });
		const allowed = await harnessUsability({
			probe: fake,
			proven: new Set<HarnessId>(),
			allowed: readAllowedHarnesses(agentDir),
			allowCommand: "x",
		});
		expect(allowed.codex.usable).toBe(true);
		setHarnessAllowed(agentDir, "codex", false);
		expect(readAllowedHarnesses(agentDir).size).toBe(0);

		const codex: Arm = { harness: "codex", strategy: "direct" };
		expect(examWinners(runs([RELAY, codex], MIN, MIN, { project: "bench/x" }), MIN).size).toBe(0);
		const wins = runs([codex, RELAY], MIN, MIN, { project: "bench/x" });
		expect([...examWinners(wins, MIN)]).toEqual(["codex"]);
		expect(examWinners(wins.slice(0, (MIN - 1) * 2), MIN).size).toBe(0);
	});

	it("routes from the table on disk and this machine's harnesses, asking about each harness once", async () => {
		writeOutcomes([...runs([RELAY], 6, 1), ...runs([RELAY, CLAUDE], 6, 6, { usd: 2 })]);
		await learnRepository({ agentDir, projectKey: PROJECT, now: NOW, env: {} });
		const { fake, asked } = probe({ "claude-code": { installed: true, signedIn: true } });
		const route = createRoute({ agentDir, probe: fake });
		const first = await route(metaTask(), profile("bug", "hard"));
		expect(first.arms.map((arm) => arm.harness)).toEqual(["relay", "claude-code"]);
		expect(first.reason).toContain("Here, that gave a proven result 6 of 6 times");
		await route(metaTask({ id: "t0002" }), profile("bug", "hard"));
		// E8: Codex is on the starting table, so it is asked about too, once.
		expect(asked).toEqual(["claude-code", "codex"]);
		// With the switch on, the meta-harness gets this router and the store.
		const parts = routerParts({ agentDir, probe: fake, env: { RELAY_META_ROUTER: "1" } });
		expect(parts.route).not.toBe(standInRoute);
		expect((await parts.route(metaTask(), profile("docs", "easy"))).arms).toHaveLength(1);
	});
});

describe("rebuilding the router table (D-101)", () => {
	it("writes the table from the outcomes and says what changed since the one it replaces", async () => {
		writeOutcomes(runs([RELAY, CLAUDE], 4, 4, { usd: 2 }));
		const first = await learnRepository({ agentDir, projectKey: PROJECT, now: NOW, env: {} });
		expect(first.file).toBe(routerTablePath(queueDir));
		expect(first.changes).toEqual([]);
		expect(readRouterTable(queueDir)?.cells[0]?.sets[0]?.local.runs).toBe(4);
		writeOutcomes(runs([RELAY, CLAUDE], 5, 5, { usd: 2 }));
		const second = await learnRepository({ agentDir, projectKey: PROJECT, now: NOW + DAY, env: {} });
		expect(second.changes.map((change) => [change.kind, change.difficulty, change.from, change.to?.key])).toEqual([
			["bug", "hard", undefined, armSetKey([RELAY, CLAUDE])],
		]);
		expect(readRouterTable(queueDir)?.builtAt).toBe(new Date(NOW + DAY).toISOString());
		expect(readRouterTable(queueDir)?.arch).toEqual({ version: ARCH.version, hash: ARCH.hash });
	});

	it("fills in pull requests from the client model's watch first while the client model is on", async () => {
		writeOutcomes(runs([RELAY], 1, 1, { at: NOW - 30 * DAY }));
		const taskId = readOutcomes(queueDir)[0]?.taskId ?? "";
		writeFileSync(
			join(queueDir, "queue.json"),
			JSON.stringify({ tasks: [{ id: taskId, pullRequest: { number: 7, url: "u" } }] }),
		);
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(
			join(agentDir, "client.json"),
			JSON.stringify({
				version: 1,
				createdAt: 0,
				person: [],
				projects: {
					[PROJECT]: {
						name: PROJECT,
						path: "/work/app",
						facts: [],
						pulls: { 7: { outcome: "edited", at: NOW - 29 * DAY, watchUntil: NOW - 15 * DAY } },
					},
				},
				history: [],
				forgotten: [],
				signals: [],
			}),
		);
		// With the client model off, the router reads GitHub itself (meta-router-amendment.test.ts); this queue names no
		// GitHub repository, so nothing is read and nothing is filled in.
		expect((await learnRepository({ agentDir, projectKey: PROJECT, now: NOW, env: {} })).filled).toEqual([]);
		expect(readOutcomes(queueDir)[0]?.pullRequest).toBeUndefined();
		expect(
			(await learnRepository({ agentDir, projectKey: PROJECT, now: NOW, env: { RELAY_CLIENT_MODEL: "1" } })).filled,
		).toEqual([{ taskId, number: 7, outcome: "merged-after-edits" }]);
		expect(readOutcomes(queueDir)[0]?.pullRequest).toBe("merged-after-edits");
		expect(runsOf(readOutcomes(queueDir))[0]).toMatchObject({ proven: true, pullRequest: "merged-after-edits" });
	});
});

describe("the weekly note (D-101)", () => {
	const learned = (outcomes: readonly ArmOutcome[]) => table(outcomes);

	it("says in one or two plain sentences what changed in the table, the lessons and relay.arch", () => {
		const built = learned([
			...runs([RELAY_REPRO, CLAUDE], 9, 7, { usd: 3 }),
			...runs([RELAY], 6, 6, { kind: "docs", difficulty: "easy" }),
		]);
		const changes = built.cells.flatMap((cell) =>
			cell.best
				? [{ kind: cell.kind, difficulty: cell.difficulty, to: cell.sets.find((set) => set.key === cell.best) }]
				: [],
		);
		expect(noteText({ changes, lessons: 2, arch: { from: 6, to: 7 }, command: "relay router" })).toBe(
			"What Relay learned this week: for hard bug fixes here it now starts two attempts at once, Relay reproducing the problem first and Claude Code (proven 7 of 9 times); for easy docs changes here it now starts one Relay attempt (proven 6 of 6 times). 2 new lessons passed Relay's checks and are in use, and Relay's own setup changed (version 6 to 7).",
		);
		expect(noteText({ changes: [], lessons: 1, command: "relay router" })).toBe(
			"What Relay learned this week: one new lesson passed Relay's checks and is in use.",
		);
		expect(
			noteText({
				changes: [{ kind: "bug", difficulty: "hard", from: "relay:direct" }],
				lessons: 0,
				command: "relay router",
			}),
		).toBe("What Relay learned this week: for hard bug fixes here it is back to its starting table.");
		const many = ["bug", "feature", "docs", "chore"].map((kind) => ({
			kind: kind as TaskKind,
			difficulty: "hard" as const,
			from: "relay:direct",
		}));
		expect(noteText({ changes: many, lessons: 0, command: "relay router" })).toBe(
			"What Relay learned this week: for hard bug fixes here it is back to its starting table; for hard features here it is back to its starting table; 2 more changes (relay router shows them).",
		);
		expect(noteText({ changes: [], lessons: 0, command: "relay router" })).toBeUndefined();
		expect(setWords([RELAY, RELAY_REPRO])).toBe(
			"two Relay attempts at once, one working straight at it and one reproducing the problem first",
		);
	});

	it("counts only the lessons the gate let in during the week", () => {
		const dir = join(agentDir, "harness", "proposals");
		mkdirSync(join(dir, "archive"), { recursive: true });
		const proposal = (id: string, appliedAt: number, overrides: Record<string, unknown> = {}) => ({
			schema: 1,
			id,
			key: `memory:${id}`,
			title: "Run the tests with npm test",
			origin: { via: "refine", inputs: [] },
			decidedBy: "gate",
			status: "live",
			createdAt: new Date(appliedAt).toISOString(),
			applied: { at: new Date(appliedAt).toISOString(), refinementId: "r1" },
			...overrides,
		});
		const write = (at: string, value: { id: string }) =>
			writeFileSync(join(at, `${value.id}.json`), JSON.stringify(value));
		write(dir, proposal("lp_20261020000000_aaaaaa", NOW - 3 * DAY));
		write(join(dir, "archive"), proposal("lp_20261021000000_bbbbbb", NOW - 2 * DAY, { status: "expired" }));
		write(dir, proposal("lp_20261001000000_cccccc", NOW - 20 * DAY));
		write(dir, proposal("lp_20261022000000_dddddd", NOW - DAY, { decidedBy: "you" }));
		write(dir, proposal("lp_20261023000000_eeeeee", NOW - DAY, { origin: { via: "before", inputs: [] } }));
		const held = proposal("lp_20261024000000_ffffff", NOW - DAY, { status: "held" });
		delete (held as { applied?: unknown }).applied;
		write(dir, held);
		expect(lessonsLetIn(agentDir, NOW - 7 * DAY, NOW)).toBe(2);
	});

	it("is made from what changed since the last note, and only when something did", () => {
		const arch6 = { ...ARCH, version: 6, hash: "6".repeat(64) };
		expect(
			makeWeeklyNote({ agentDir, queueDir, table: learned(runs([RELAY], 2, 2)), now: NOW, arch: arch6 }),
		).toBeUndefined();
		const note = makeWeeklyNote({
			agentDir,
			queueDir,
			table: learned(runs([RELAY, CLAUDE], 6, 5)),
			now: NOW + 7 * DAY,
			arch: ARCH,
		});
		expect(note?.text).toBe(
			`What Relay learned this week: for hard bug fixes here it now starts two attempts at once, Relay and Claude Code (proven 5 of 6 times). Relay's own setup changed (version 6 to ${ARCH.version}).`,
		);
		// The same table a week later: nothing new to say.
		const again = makeWeeklyNote({
			agentDir,
			queueDir,
			table: learned(runs([RELAY, CLAUDE], 6, 5)),
			now: NOW + 14 * DAY,
			arch: ARCH,
		});
		expect(again).toBeUndefined();
		const file = JSON.parse(readFileSync(notesPath(queueDir), "utf8"));
		expect(file.notes.map((each: { text: string }) => each.text)).toEqual([note?.text]);
		expect(file.seen.at).toBe(new Date(NOW + 14 * DAY).toISOString());
	});

	it("is shown once, the first time Relay starts after it is made, and never again", () => {
		expect(takeNoteFor(queueDir, NOW)).toBeUndefined();
		expect(existsSync(notesPath(queueDir))).toBe(false);
		makeWeeklyNote({
			agentDir,
			queueDir,
			table: learned(runs([RELAY], 6, 6, { kind: "docs", difficulty: "easy" })),
			now: NOW,
		});
		makeWeeklyNote({ agentDir, queueDir, table: learned(runs([RELAY, CLAUDE], 6, 6)), now: NOW + 7 * DAY });
		const shown = takeNoteFor(queueDir, NOW + 8 * DAY);
		expect(shown).toBe(
			"What Relay learned this week: for hard bug fixes here it now starts two attempts at once, Relay and Claude Code (proven 6 of 6 times); for easy docs changes here it is back to its starting table.",
		);
		expect(takeNoteFor(queueDir, NOW + 8 * DAY + 1000)).toBeUndefined();
		const file = JSON.parse(readFileSync(notesPath(queueDir), "utf8"));
		expect(file.notes.map((each: { shownAt?: string }) => each.shownAt)).toEqual([
			new Date(NOW + 8 * DAY).toISOString(),
			new Date(NOW + 8 * DAY).toISOString(),
		]);
	});

	it("is found for the repository the chat starts in", async () => {
		const repo = gitRepo(join(root, "app"));
		const identity = await resolveRepoIdentity(repo);
		const dir = queueDirFor(join(agentDir, "supervisor"), identity);
		makeWeeklyNote({ agentDir, queueDir: dir, table: learned(runs([RELAY], 6, 6)), now: NOW });
		expect(await takeLearnedNote({ cwd: repo, agentDir, now: NOW })).toContain("What Relay learned this week:");
		expect(await takeLearnedNote({ cwd: repo, agentDir, now: NOW })).toBeUndefined();
		expect(await takeLearnedNote({ cwd: join(root, "nowhere"), agentDir, now: NOW })).toBeUndefined();
	});
});

describe("the weekly rebuild in the background service (D-101)", () => {
	it("keeps one job on relay.arch's schedule, and replaces one on an old schedule", () => {
		const store = routerScheduleStore(agentDir);
		store.create({
			activeSessionId: "meta:router",
			sessionId: "meta:router",
			sessionFile: "",
			cwd: "",
			prompt: "router-learn",
			scheduleText: "0 1 * * *",
			now: new Date(NOW),
		});
		const learning = startRouterLearning({
			agentDir,
			log: () => {},
			env: { RELAY_META_ROUTER: "1" },
			now: () => new Date(NOW),
		});
		learning?.stop();
		const active = store.list().filter((job) => job.status === "active");
		expect(active.map((job) => job.schedule.expression)).toEqual([RULES.learnSchedule]);
		const again = startRouterLearning({
			agentDir,
			log: () => {},
			env: { RELAY_META_ROUTER: "1" },
			now: () => new Date(NOW),
		});
		again?.stop();
		expect(
			store
				.list()
				.filter((job) => job.status === "active")
				.map((job) => job.id),
		).toEqual(active.map((job) => job.id));
	});

	it("rebuilds every repository with outcomes when it fires, and writes the week's note", async () => {
		writeFileSync(join(queueDir, "queue.json"), JSON.stringify({ tasks: [] }));
		writeOutcomes(runs([RELAY, CLAUDE], 6, 6, { usd: 2 }));
		const quiet = repositoryDir(agentDir, "acme/quiet");
		mkdirSync(quiet, { recursive: true });
		writeFileSync(join(quiet, "queue.json"), JSON.stringify({ tasks: [] }));
		const lines: string[] = [];
		let clock = new Date(NOW - DAY);
		const learning = startRouterLearning({
			agentDir,
			log: (line) => lines.push(line),
			env: { RELAY_META_ROUTER: "1" },
			now: () => clock,
		});
		expect(learning).toBeDefined();
		const next = new Date(routerScheduleStore(agentDir).list()[0]?.nextRunAt ?? 0);
		expect(next.getDay()).toBe(1);
		expect(next.getHours()).toBe(6);
		clock = new Date(next.getTime() + 1000);
		expect(await learning?.runDue(clock)).toBe(1);
		learning?.stop();
		expect(lines).toEqual(["The router learned for acme/app: 1 change, and a note on what it learned."]);
		expect(readRouterTable(queueDir)?.cells[0]?.best).toBe(armSetKey([RELAY, CLAUDE]));
		expect(existsSync(routerTablePath(quiet))).toBe(false);
		expect(takeNoteFor(queueDir, clock.getTime())).toContain(
			"for hard bug fixes here it now starts two attempts at once",
		);
	});

	it("learns for every repository once benchmark results were imported, and one that fails does not stop the rest", async () => {
		writeFileSync(join(queueDir, "queue.json"), JSON.stringify({ tasks: [] }));
		const other = repositoryDir(agentDir, "acme/other");
		mkdirSync(join(other, "meta", "router.json"), { recursive: true });
		writeFileSync(join(other, "queue.json"), JSON.stringify({ tasks: [] }));
		importSharedOutcomes(
			agentDir,
			runs([RELAY], 20, 20, { project: "bench/x" })
				.map((line) => JSON.stringify(line))
				.join("\n"),
		);
		const results = await learnTheWeek({ agentDir, now: NOW, env: {} });
		expect(results.map((each) => [each.projectKey, each.error === undefined])).toEqual([
			["acme/app", true],
			["acme/other", false],
		]);
		expect(readRouterTable(queueDir)?.runs).toEqual({ local: 0, shared: 20 });
	});
});

describe("relay router (D-101)", () => {
	const fake: HarnessProbe = async (harness) => ({
		installed: harness === "claude-code",
		signedIn: harness === "claude-code",
	});

	it("imports benchmark results, rebuilds the table, shows it, and lets the person allow a harness", async () => {
		const repo = gitRepo(join(root, "app"));
		const identity = await resolveRepoIdentity(repo);
		const key = `${identity.owner}/${identity.name}`;
		const dir = queueDirFor(join(agentDir, "supervisor"), identity);
		const bench = join(root, "bench.jsonl");
		writeFileSync(
			bench,
			`${runs([RELAY, CLAUDE], 20, 18, { project: "bench/terminal-bench", usd: 2 })
				.map((line) => JSON.stringify(line))
				.join("\n")}\n`,
		);
		const out: string[] = [];
		const options = { agentDir, cwd: repo, print: (line: string) => out.push(line), now: NOW, probe: fake, env: {} };
		expect(await runRouterCommand(["learn", "--import", bench], options)).toBe(0);
		expect(out).toEqual([
			"Imported 40 benchmark results from " + bench + ".",
			`Rebuilt the router table for ${key} from 0 tasks here and 20 imported benchmark results.`,
			"  hard bug fixes now start two attempts at once, Relay and Claude Code (18 of 20 in Relay's benchmark runs; about $4.00 a task)",
		]);
		expect(readRouterTable(dir)?.projectKey).toBe(key);

		out.length = 0;
		expect(await runRouterCommand([], options)).toBe(0);
		expect(out[0]).toBe(`How Relay starts tasks in ${key}`);
		expect(out).toContain("Learned here:");
		expect(out).toContain(
			"  hard bug fixes: two attempts at once, Relay and Claude Code (18 of 20 in Relay's benchmark runs; about $4.00 a task)",
		);
		expect(out).toContain("  Claude Code is installed and signed in here.");
		// E8: Codex needs no permission to start on hard tasks; here it is not installed.
		expect(out).toContain("  Codex is not installed here.");

		out.length = 0;
		expect(await runRouterCommand(["allow", "codex"], options)).toBe(0);
		expect(out).toEqual([
			"Relay may start Codex on this machine when it is installed and signed in. relay router disallow codex takes it back.",
		]);
		out.length = 0;
		await runRouterCommand(["--json"], options);
		expect(JSON.parse(out.join("\n")).usability.codex).toEqual({ usable: false, why: "Codex is not installed here" });
		await expect(runRouterCommand(["allow", "aider"], options)).rejects.toThrow(
			"Usage: relay router allow <claude-code|codex>",
		);
		await expect(runRouterCommand(["learn"], { ...options, cwd: join(root) })).rejects.toThrow("is not inside one");
		out.length = 0;
		expect(await runRouterCommand(["learn", "--import", bench], { ...options, cwd: root })).toBe(0);
		expect(out).toEqual([
			`Imported 0 benchmark results from ${bench} (40 lines this machine had already).`,
			"The weekly rebuild uses them in every repository; run this inside one to rebuild its table now.",
		]);
	});
});

function gitRepo(path: string): string {
	mkdirSync(path, { recursive: true });
	const git = (...args: string[]) =>
		execFileSync("git", ["-c", "user.name=Relay Test", "-c", "user.email=test@example.com", ...args], {
			cwd: path,
			stdio: ["ignore", "pipe", "ignore"],
		});
	git("init", "-q", "-b", "main");
	writeFileSync(join(path, "README.md"), "# app\n");
	git("add", "README.md");
	git("commit", "-q", "-m", "init");
	return realpathSync(path);
}
