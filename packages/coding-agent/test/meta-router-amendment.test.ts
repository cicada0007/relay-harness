/**
 * The router's gaps closed (D-101, amended 25 Oct 2026):
 *
 * - **Exploring.** On one task in ten, chosen by its id alone, one arm is added to the chosen set or swapped, for a set
 *   with too few results here; never on a task worked one attempt at a time, nor one too small for one more arm, nor
 *   with a harness that cannot be used here, and the plan's reason says so.
 * - **What became of the pull requests, without the client model.** With the client model off, the router reads each
 *   pull request it waits on from GitHub itself, by D-96's own rules (a fake GitHub API stands in), and asks GitHub
 *   nothing when it waits on none; with the client model on, its record is used and GitHub is not asked twice.
 * - **The weekly note everywhere a person looks.** The Relay window's Home and the panel's Overview show it too, and a
 *   note is shown once across the chat, the window and the panel.
 *
 * Scratch folders, a fake GitHub API, fake harness probes and a fake clock only: no model, no GitHub, no `claude`.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { queueDirFor, resolveRepoIdentity } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { relayArch } from "../src/core/arch/arch.js";
import { describeArch } from "../src/core/arch/words.js";
import type { GitHubPullReaderOptions } from "../src/core/client/pulls.js";
import type { MetaContext } from "../src/core/meta/parts.js";
import { exploresTask, taskDraw } from "../src/core/meta/router/explore.js";
import type { HarnessProbe, Usability } from "../src/core/meta/router/harnesses.js";
import { buildRouterTable, learnRepository } from "../src/core/meta/router/learn.js";
import { makeWeeklyNote, notesPath, takeLearnedNote } from "../src/core/meta/router/note.js";
import { createRoute, planRoute } from "../src/core/meta/router/route.js";
import { outcomesPath, readOutcomes, repositoryDir } from "../src/core/meta/router/store.js";
import { armSetKey, routerRules } from "../src/core/meta/router/table.js";
import type {
	ArmOutcome,
	ArmSpec,
	HarnessId,
	MetaParts,
	MetaTask,
	TaskDifficulty,
	TaskKind,
	TaskProfile,
} from "../src/core/meta/types.js";
import { createRealParts } from "../src/core/meta/wire.js";
import type { PanelLearnedNotes } from "../src/panel/api-types.js";
import { routerRulesBeforeDecision10 } from "./fixtures/router-table-before-decision-10.js";
import { openPanel } from "./panel-headless.js";
import { openWindow } from "./window-headless.js";
import { startWindowPanel, type WindowPanel } from "./window-test-server.js";

const NOW = Date.parse("2026-10-26T06:00:00.000Z");
const DAY = 24 * 60 * 60 * 1000;
const PROJECT = "acme/app";
const ARCH = relayArch();
const RULES = routerRules(ARCH);
const MIN = ARCH.selfModel.minSamples;

let root: string;
let agentDir: string;
let queueDir: string;
let open: WindowPanel | undefined;

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "meta-router-amend-")));
	agentDir = join(root, "agent");
	queueDir = repositoryDir(agentDir, PROJECT);
	mkdirSync(queueDir, { recursive: true });
});

afterEach(async () => {
	await open?.panel.close();
	open = undefined;
	rmSync(root, { recursive: true, force: true });
});

type Arm = { harness: HarnessId; strategy: ArmSpec["strategy"] };
const RELAY: Arm = { harness: "relay", strategy: "direct" };
const RELAY_PLAN: Arm = { harness: "relay", strategy: "plan-first" };
const CLAUDE: Arm = { harness: "claude-code", strategy: "direct" };

const usable = (why: string): Usability => ({ usable: true, why });
const ALL_USABLE: Record<HarnessId, Usability> = {
	relay: usable("Relay is always here"),
	"claude-code": usable("Claude Code is installed and signed in here"),
	codex: usable("Codex is installed and signed in here"),
};
const RELAY_ONLY: Record<HarnessId, Usability> = {
	relay: usable("Relay is always here"),
	"claude-code": { usable: false, why: "Claude Code is not installed here" },
	codex: { usable: false, why: "Codex is not installed here" },
};

/** Task ids the router explores on at one in ten, and ones it does not, as the hash of each id says. */
const EXPLORES = ["t0003", "t0007", "t0010", "t0014", "t0019"];
const STAYS = ["t0001", "t0002", "t0004", "t0005"];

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

/**
 * Exploring is worked out against the starting table as it was before decision 10 (30 Oct 2026), pinned in
 * `fixtures/router-table-before-decision-10.ts`: these plans are about how an arm is added or swapped, which the table
 * only feeds. `rules` gives relay.arch's own table instead.
 */
const RULES_BEFORE_DECISION_10 = routerRulesBeforeDecision10(RULES);

function plan(
	id: string,
	kind: TaskKind,
	difficulty: TaskDifficulty,
	options: {
		usability?: Record<HarnessId, Usability>;
		budgetUsd?: number;
		oneAtATime?: boolean;
		local?: ArmOutcome[];
		rules?: typeof RULES;
	} = {},
) {
	return planRoute({
		task: metaTask({ id, budgetUsd: options.budgetUsd ?? 10 }),
		profile: profile(kind, difficulty),
		rules: options.rules ?? RULES_BEFORE_DECISION_10,
		minSamples: MIN,
		...(options.local
			? { table: buildRouterTable({ projectKey: PROJECT, local: options.local, shared: [], now: NOW, arch: ARCH }) }
			: {}),
		usability: options.usability ?? ALL_USABLE,
		...(options.oneAtATime ? { oneAtATime: true } : {}),
	});
}

const armsOf = (arms: readonly ArmSpec[]) => arms.map((arm) => [arm.harness, arm.strategy, arm.budgetUsd]);

let seq = 0;
/** The outcome lines of one run of `arms` on task `taskId`, the first arm verified and picked when `proven`. */
function run(
	arms: readonly Arm[],
	options: { taskId?: string; kind?: TaskKind; difficulty?: TaskDifficulty; proven?: boolean; at?: number } = {},
): ArmOutcome[] {
	seq += 1;
	const at = new Date(options.at ?? NOW - 30 * DAY + seq * 1000).toISOString();
	return arms.map((arm, index) => ({
		at,
		projectKey: PROJECT,
		taskId: options.taskId ?? `r${String(seq).padStart(4, "0")}`,
		kind: options.kind ?? "bug",
		difficulty: options.difficulty ?? "hard",
		arm: { ...arm, model: "default", budgetUsd: 4, where: "local" },
		ending: "finished",
		verified: options.proven !== false && index === 0,
		picked: options.proven !== false && index === 0,
		costUsd: 1,
		durationMs: 60_000,
		armId: `a${index + 1}`,
	}));
}

function runs(arms: readonly Arm[], count: number, options: Parameters<typeof run>[1] = {}): ArmOutcome[] {
	return Array.from({ length: count }, () => run(arms, options)).flat();
}

describe("exploring (D-101, amended 25 Oct 2026)", () => {
	it("explores on about one task in ten, chosen by the task's id alone", () => {
		expect(RULES.exploreShare).toBe(0.1);
		const ids = Array.from({ length: 1000 }, (_, index) => `t${String(index + 1).padStart(4, "0")}`);
		const exploring = ids.filter((id) => exploresTask(id, 0.1));
		expect(exploring).toHaveLength(97);
		expect(exploring.slice(0, 5)).toEqual(EXPLORES);
		for (const id of STAYS) expect(exploresTask(id, 0.1)).toBe(false);
		// The same id draws the same number every time, so a task's retries explore the same way.
		expect(taskDraw("t0003", "explore")).toBe(taskDraw("t0003", "explore"));
		expect(ids.filter((id) => exploresTask(id, 0.1))).toEqual(exploring);
		expect(ids.some((id) => exploresTask(id, 0))).toBe(false);
		expect(ids.every((id) => exploresTask(id, 1))).toBe(true);
		expect(describeArch(ARCH, "test")).toContain(
			"  On 10% of tasks, chosen by the task's id, one arm is added or swapped for a set with too few results here, to learn about it; never on a task worked one attempt at a time or too small for the extra arm.",
		);
	});

	it("adds or swaps one arm for a set with too few results here, and says so in the plan's reason", () => {
		const usual = plan("t0001", "bug", "hard");
		// E8: a hard task starts Codex too, once it can be used.
		expect(armsOf(usual.arms)).toEqual([
			["relay", "reproduce-first", 2.66],
			["claude-code", "direct", 2.66],
			["codex", "direct", 2.66],
		]);
		expect(usual.reason).not.toContain("To learn");

		const swapped = plan("t0003", "bug", "hard");
		expect(armsOf(swapped.arms)).toEqual([
			["claude-code", "direct", 2.66],
			["codex", "direct", 2.66],
			["codex", "reproduce-first", 2.66],
		]);
		expect(swapped.reason).toBe(
			"A hard bug fix: three attempts at once, Relay reproducing the problem first, Claude Code and Codex. On hard tasks a second attempt and a good pick did better than one attempt in Relay's tests; Codex joins as a third once it is installed and signed in here. This is Relay's starting table until 5 hard bug fixes worked the same way have finished here; none have so far. To learn, Codex reproducing the problem first takes the place of Relay reproducing the problem first on this task: hard bug fixes worked with these attempts have no results here yet, too few for the router to choose them itself (it needs 5). About one task in 10 tries a way like this. Each may spend up to $2.66, with $2.00 kept for checking the results. For a task this hard: Claude Code on opus and Codex at high effort, unless you set a model with /model.",
		);

		const added = plan("t0003", "docs", "easy", { usability: RELAY_ONLY });
		expect(armsOf(added.arms)).toEqual([
			["relay", "direct", 4],
			["relay", "plan-first", 4],
		]);
		expect(added.reason).toContain(
			"To learn, this task also tries Relay planning first: easy docs changes worked with these attempts have no results here yet",
		);
		// With every arm's share, the plan never spends more than the task's own budget.
		expect(added.budgetUsd).toBe(10);
		expect(added.arms.reduce((sum, arm) => sum + arm.budgetUsd, 0)).toBeLessThanOrEqual(8);

		// Two Relay arms: the one that gives its place is named by how it works.
		const twoRelays = plan("t0007", "bug", "hard", { usability: RELAY_ONLY });
		expect(armsOf(twoRelays.arms)).toEqual([
			["relay", "reproduce-first", 4],
			["relay", "plan-first", 4],
		]);
		expect(twoRelays.reason).toContain(
			"To learn, Relay planning first takes the place of Relay working straight at it on this task:",
		);

		// relay.arch's own table since decision 10: the one Codex arm of an easy task stays, and one is added beside it.
		const current = plan("t0003", "docs", "easy", { rules: RULES });
		expect(armsOf(current.arms)).toEqual([
			["claude-code", "direct", 4],
			["codex", "direct", 4],
		]);
		expect(current.reason).toContain(
			"An easy docs change: one Codex attempt. One agent: codex when it is signed in here, else claude, else Relay's own.",
		);
		expect(current.reason).toContain("To learn, this task also tries Claude Code:");
		// And a hard task's race: Relay's own arm takes one place, to learn.
		const raced = plan("t0007", "bug", "hard", { rules: RULES });
		expect(armsOf(raced.arms)).toEqual([
			["relay", "direct", 4],
			["codex", "direct", 4],
		]);
		expect(raced.reason).toContain("To learn, Relay takes the place of Claude Code on this task:");
	});

	it("never explores a task worked one attempt at a time, one too small for one more arm, or one with no budget", () => {
		const usual = plan("t0001", "docs", "easy");
		expect(plan("t0003", "docs", "easy", { oneAtATime: true })).toEqual(usual);
		// $1.00 keeps $0.20 for checking and leaves $0.80: under $0.50 each for two arms, so not even a swap.
		const small = plan("t0003", "docs", "easy", { budgetUsd: 1 });
		expect(armsOf(small.arms)).toEqual([["relay", "direct", 0.8]]);
		expect(small.reason).not.toContain("To learn");
		// $1.25 leaves $1.00, $0.50 each for two.
		expect(plan("t0003", "docs", "easy", { budgetUsd: 1.25 }).reason).toContain("To learn");
		const none = plan("t0003", "docs", "easy", { budgetUsd: 0 });
		expect(armsOf(none.arms)).toEqual([["relay", "direct", 0]]);
		expect(none.reason).not.toContain("To learn");
		// A task with no spend limit has room for one more arm.
		const unlimited = plan("t0003", "docs", "easy", { budgetUsd: Number.POSITIVE_INFINITY });
		expect(unlimited.arms.length).toBeGreaterThanOrEqual(1);
		expect(unlimited.reason).toContain("To learn");
		for (const id of STAYS) expect(plan(id, "bug", "hard").reason).not.toContain("To learn");
	});

	it("explores only towards a set with too few results here, never twice the same arm, never a harness it cannot use", () => {
		// Relay alone leads easy docs changes here; Relay planning first alone has its 5 results already.
		const leads = [
			...runs([RELAY], 6, { kind: "docs", difficulty: "easy" }),
			...runs([RELAY_PLAN], 5, { kind: "docs", difficulty: "easy", proven: false }),
		];
		const learned = plan("t0003", "docs", "easy", { usability: RELAY_ONLY, local: leads });
		expect(armsOf(learned.arms)).toEqual([
			["relay", "direct", 4],
			["relay", "plan-first", 4],
		]);
		expect(learned.reason).toBe(
			"An easy docs change: one Relay attempt. Here, that gave a proven result 6 of 6 times, for about $1.00 a task: the best of what fits this task's budget. To learn, this task also tries Relay planning first: easy docs changes worked with these attempts have no results here yet, too few for the router to choose them itself (it needs 5). About one task in 10 tries a way like this. Each may spend up to $4.00, with $2.00 kept for checking the results.",
		);
		// Once that set has a result, the count is said; once it has its 5, there is nothing left to learn here.
		const one = [...leads, ...run([RELAY, RELAY_PLAN], { kind: "docs", difficulty: "easy" })];
		expect(plan("t0003", "docs", "easy", { usability: RELAY_ONLY, local: one }).reason).toContain(
			"easy docs changes worked with these attempts have 1 result here, too few",
		);
		const known = [...leads, ...runs([RELAY, RELAY_PLAN], 5, { kind: "docs", difficulty: "easy" })];
		const settled = plan("t0003", "docs", "easy", { usability: RELAY_ONLY, local: known });
		expect(armsOf(settled.arms)).toEqual([["relay", "direct", 8]]);
		expect(settled.reason).not.toContain("To learn");

		const ids = Array.from({ length: 400 }, (_, index) => `t${String(index + 1).padStart(4, "0")}`).filter((id) =>
			exploresTask(id, 0.1),
		);
		for (const id of ids) {
			const relayOnly = plan(id, "bug", "hard", { usability: RELAY_ONLY });
			expect(relayOnly.arms.every((arm) => arm.harness === "relay")).toBe(true);
			const docs = plan(id, "docs", "hard");
			expect(docs.arms.some((arm) => arm.strategy === "reproduce-first")).toBe(false);
			for (const each of [relayOnly, docs]) {
				const keys = each.arms.map((arm) => armSetKey([arm]));
				expect(new Set(keys).size).toBe(keys.length);
				expect(each.reason).toContain("To learn");
				expect(each.arms.every((arm) => arm.budgetUsd >= RULES.minArmUsd)).toBe(true);
			}
		}
	});

	it("is told by the queue when a task is worked one attempt at a time", async () => {
		const probe: HarnessProbe = async () => ({ installed: true, signedIn: true });
		const route = createRoute({ agentDir, probe });
		expect((await route(metaTask({ id: "t0003" }), profile("bug", "hard"))).reason).toContain("To learn");
		expect(
			(await route(metaTask({ id: "t0003" }), profile("bug", "hard"), { oneAtATime: true })).reason,
		).not.toContain("To learn");

		// The wiring: the queue runner says so in the context, and the real router hears it.
		const real = createRealParts({
			agentDir,
			env: { RELAY_META_ROUTER: "1" },
			services: async () => {
				throw new Error("no services in this test");
			},
			verifierCall: () => {
				throw new Error("no verifier in this test");
			},
			probe,
		});
		const context = (oneAtATime: boolean): MetaContext => ({
			checks: ["npm test"],
			e2b: false,
			queueChecks: async () => [],
			runArms: async () => [],
			...(oneAtATime ? { oneAtATime: true } : {}),
		});
		const stand = {} as MetaParts;
		const routeOf = (oneAtATime: boolean) => real.forAttempt(context(oneAtATime), stand).route;
		expect((await routeOf(false)?.(metaTask({ id: "t0003" }), profile("bug", "hard")))?.reason).toContain("To learn");
		expect((await routeOf(true)?.(metaTask({ id: "t0003" }), profile("bug", "hard")))?.reason).not.toContain(
			"To learn",
		);
		const source = readFileSync(fileURLToPath(new URL("../src/core/meta/queue-runner.ts", import.meta.url)), "utf8");
		expect(source).toContain("? { attempts: 1, oneAtATime: true }");
	});
});

// ── What became of the pull requests ──

interface FakePull {
	state: "open" | "closed";
	merged_at: string | null;
	closed_at: string | null;
	merge_commit_sha: string | null;
	head: { sha: string };
}

/** A stand-in for api.github.com: the pull requests, the default branch's commits, and every request it got. */
function fakeGitHub(
	pulls: Record<number, FakePull>,
	commits: Array<{ message: string; at: number; login?: string }>,
	options: { failReverts?: boolean } = {},
) {
	const requests: Array<{ path: string; auth: string | null }> = [];
	const reply = (status: number, body: unknown) =>
		new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
	const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(String(input));
		requests.push({ path: `${url.pathname}${url.search}`, auth: new Headers(init?.headers).get("authorization") });
		const pull = /^\/repos\/acme\/app\/pulls\/(\d+)$/u.exec(url.pathname);
		if (pull) {
			const found = pulls[Number(pull[1])];
			return found ? reply(200, found) : reply(404, { message: "Not Found" });
		}
		if (/^\/repos\/acme\/app\/issues\/\d+$/u.test(url.pathname)) return reply(200, { closed_by: { login: "maya" } });
		if (url.pathname === "/repos/acme/app/commits") {
			if (options.failReverts) return reply(500, { message: "Server Error" });
			const since = Date.parse(url.searchParams.get("since") ?? "");
			return reply(
				200,
				commits
					.filter((commit) => commit.at >= since)
					.map((commit) => ({
						commit: { message: commit.message, committer: { date: new Date(commit.at).toISOString() } },
						author: commit.login ? { login: commit.login } : null,
					})),
			);
		}
		return reply(404, { message: "Not Found" });
	}) as typeof globalThis.fetch;
	return { fetch, requests, paths: () => requests.map((each) => each.path.replace(/\?.*$/u, "")) };
}

const iso = (at: number) => new Date(at).toISOString();
const sha = (letter: string) => letter.repeat(40);

function merged(at: number, head: string, merge: string): FakePull {
	return { state: "closed", merged_at: iso(at), closed_at: iso(at), merge_commit_sha: merge, head: { sha: head } };
}

/** The queue's file: tasks with their commit and pull request, on the GitHub repository `github`. */
function writeQueue(
	tasks: Array<{ id: string; number: number; commit: string }>,
	github: string | undefined = PROJECT,
) {
	writeFileSync(
		join(queueDir, "queue.json"),
		JSON.stringify({
			version: 2,
			repo: { owner: "acme", name: "app", path: "/work/app", ...(github ? { github } : {}) },
			baseBranch: "origin/main",
			nextSeq: tasks.length + 1,
			tasks: tasks.map((task) => ({
				id: task.id,
				title: task.id,
				commit: task.commit,
				pullRequest: { number: task.number, url: `https://github.com/acme/app/pull/${task.number}` },
			})),
		}),
	);
}

function writeOutcomes(outcomes: readonly ArmOutcome[]): void {
	mkdirSync(join(queueDir, "meta"), { recursive: true });
	writeFileSync(outcomesPath(queueDir), `${outcomes.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

const TOKEN: GitHubPullReaderOptions = { env: { GITHUB_TOKEN: "test-token" } };

describe("what became of the pull requests, without the client model (D-101, amended 25 Oct 2026)", () => {
	/** Seven pull requests the meta-harness opened, one of each kind of ending, and one the queue opened alone. */
	function sevenPulls() {
		const tasks = [1, 2, 3, 4, 5, 6, 7, 8].map((number) => ({
			id: `t${number}`,
			number,
			commit: sha(String(number)),
		}));
		writeQueue(tasks);
		writeOutcomes(tasks.slice(0, 7).flatMap((task) => run([RELAY], { taskId: task.id, at: NOW - 25 * DAY })));
		const twentyDaysAgo = NOW - 20 * DAY;
		const github = fakeGitHub(
			{
				1: merged(twentyDaysAgo, sha("1"), sha("a")),
				2: merged(twentyDaysAgo, sha("e"), sha("b")),
				3: {
					state: "closed",
					merged_at: null,
					closed_at: iso(NOW - 5 * DAY),
					merge_commit_sha: null,
					head: { sha: sha("3") },
				},
				4: merged(twentyDaysAgo, sha("4"), sha("c")),
				5: merged(NOW - 3 * DAY, sha("5"), sha("d")),
				6: { state: "open", merged_at: null, closed_at: null, merge_commit_sha: null, head: { sha: sha("6") } },
				7: merged(twentyDaysAgo, sha("7"), sha("f")),
				8: merged(twentyDaysAgo, sha("8"), sha("9")),
			},
			[
				// Three days after #4 merged: within its 14 days, so #4 was reverted.
				{ message: `Revert "t4"\n\nThis reverts commit ${sha("c").slice(0, 12)}.`, at: twentyDaysAgo + 3 * DAY },
				// Sixteen days after #7 merged: too late to count against it.
				{ message: `Revert "t7"\n\nThis reverts commit ${sha("f")}.`, at: twentyDaysAgo + 16 * DAY },
			],
		);
		return { github };
	}

	it("reads each pull request it waits on from GitHub itself, by the client model's own rules", async () => {
		const { github } = sevenPulls();
		// Lessons (D-109) are on with the meta-harness since decision 10 and read an edited pull request again for its
		// change; this test is about the router's own reads, so they are off here.
		const env = { RELAY_META_LESSONS: "0" };
		const first = await learnRepository({
			agentDir,
			projectKey: PROJECT,
			now: NOW,
			env,
			github: { ...TOKEN, fetch: github.fetch },
		});
		expect(first.filled).toEqual([
			{ taskId: "t1", number: 1, outcome: "merged" },
			{ taskId: "t2", number: 2, outcome: "merged-after-edits" },
			{ taskId: "t3", number: 3, outcome: "closed" },
			{ taskId: "t4", number: 4, outcome: "reverted" },
			{ taskId: "t7", number: 7, outcome: "merged" },
		]);
		// Only the meta-harness's pull requests, each once, the default branch's commits once, with the publisher's token.
		expect(github.paths()).toEqual([
			"/repos/acme/app/pulls/1",
			"/repos/acme/app/pulls/2",
			"/repos/acme/app/pulls/3",
			"/repos/acme/app/pulls/4",
			"/repos/acme/app/pulls/5",
			"/repos/acme/app/pulls/6",
			"/repos/acme/app/pulls/7",
			"/repos/acme/app/issues/3",
			"/repos/acme/app/commits",
		]);
		expect(github.requests.every((each) => each.auth === "Bearer test-token")).toBe(true);
		expect(github.requests.at(-1)?.path).toContain(`since=${encodeURIComponent(iso(NOW - 20 * DAY))}`);
		const byTask = new Map(readOutcomes(queueDir).map((line) => [line.taskId, line.pullRequest]));
		expect(Object.fromEntries(byTask)).toEqual({
			t1: "merged",
			t2: "merged-after-edits",
			t3: "closed",
			t4: "reverted",
			t5: undefined,
			t6: undefined,
			t7: "merged",
		});
		// What became of them is what the router learns from: 1.5, 1.25, 0.5, -1, 1 and 1 (proven, not final), 1.5.
		expect(first.table.cells[0]?.sets[0]?.score).toBe(0.8214);

		// The next pass reads only what is still open or watched; twelve days later #5's watch is over.
		github.requests.length = 0;
		expect(
			(
				await learnRepository({
					agentDir,
					projectKey: PROJECT,
					now: NOW,
					github: { ...TOKEN, fetch: github.fetch },
					env,
				})
			).filled,
		).toEqual([]);
		expect(github.paths()).toEqual(["/repos/acme/app/pulls/5", "/repos/acme/app/pulls/6", "/repos/acme/app/commits"]);
		const later = await learnRepository({
			agentDir,
			projectKey: PROJECT,
			now: NOW + 12 * DAY,
			env,
			github: { ...TOKEN, fetch: github.fetch },
		});
		expect(later.filled).toEqual([{ taskId: "t5", number: 5, outcome: "merged" }]);
	});

	it("asks GitHub nothing when no pull request waits on an outcome, and fills nothing in without a token", async () => {
		const { github } = sevenPulls();
		let tokenAsked = 0;
		const noToken: GitHubPullReaderOptions = {
			env: {},
			ghToken: async () => {
				tokenAsked += 1;
				return undefined;
			},
			fetch: github.fetch,
		};
		expect(
			(await learnRepository({ agentDir, projectKey: PROJECT, now: NOW, env: {}, github: noToken })).filled,
		).toEqual([]);
		expect(tokenAsked).toBe(1);
		expect(github.requests).toEqual([]);
		// Once what it waited on is filled in, nothing waits: no token is looked for and nothing is read.
		writeQueue([
			{ id: "t1", number: 1, commit: sha("1") },
			{ id: "t8", number: 8, commit: sha("8") },
		]);
		await learnRepository({
			agentDir,
			projectKey: PROJECT,
			now: NOW,
			env: {},
			github: { ...TOKEN, fetch: github.fetch },
		});
		expect(github.paths()).toEqual(["/repos/acme/app/pulls/1", "/repos/acme/app/commits"]);
		github.requests.length = 0;
		await learnRepository({ agentDir, projectKey: PROJECT, now: NOW + 31 * DAY, env: {}, github: noToken });
		expect(tokenAsked).toBe(1);
		expect(github.requests).toEqual([]);
		// A queue with no GitHub repository is not read either.
		writeQueue([{ id: "t1", number: 1, commit: sha("1") }], undefined);
		await learnRepository({ agentDir, projectKey: PROJECT, now: NOW, env: {}, github: noToken });
		expect(tokenAsked).toBe(1);
	});

	it("calls no merge final while the default branch's reverts cannot be read", async () => {
		writeQueue([
			{ id: "t1", number: 1, commit: sha("1") },
			{ id: "t3", number: 3, commit: sha("3") },
		]);
		writeOutcomes([...run([RELAY], { taskId: "t1" }), ...run([RELAY], { taskId: "t3" })]);
		const github = fakeGitHub(
			{
				1: merged(NOW - 20 * DAY, sha("1"), sha("a")),
				3: {
					state: "closed",
					merged_at: null,
					closed_at: iso(NOW - DAY),
					merge_commit_sha: null,
					head: { sha: sha("3") },
				},
			},
			[],
			{ failReverts: true },
		);
		const learned = await learnRepository({
			agentDir,
			projectKey: PROJECT,
			now: NOW,
			env: {},
			github: { ...TOKEN, fetch: github.fetch },
		});
		expect(learned.filled).toEqual([{ taskId: "t3", number: 3, outcome: "closed" }]);
	});

	it("uses the client model's record while it is on, and never asks GitHub twice", async () => {
		const { github } = sevenPulls();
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
						pulls: { 1: { outcome: "merged", at: NOW - 20 * DAY, watchUntil: NOW - 6 * DAY } },
					},
				},
				history: [],
				forgotten: [],
				signals: [],
			}),
		);
		const learned = await learnRepository({
			agentDir,
			projectKey: PROJECT,
			now: NOW,
			env: { RELAY_CLIENT_MODEL: "1" },
			github: { ...TOKEN, fetch: github.fetch },
		});
		expect(learned.filled).toEqual([{ taskId: "t1", number: 1, outcome: "merged" }]);
		expect(github.requests).toEqual([]);
	});

	it("is what relay queue run does as it starts, with the router on, whether or not the client model is", () => {
		const source = readFileSync(fileURLToPath(new URL("../src/cli/queue-command.ts", import.meta.url)), "utf8");
		const start = source.indexOf("const clientProject = clientModelEnabled()");
		const block = source.slice(start, source.indexOf("// D-92:", start));
		// The fill-in is outside the client model's block, behind the router's switch, and never holds the run long.
		expect(block).toMatch(
			/\n\t\t\}\n\t\t\/\/ D-101:[^\n]*\n[^\n]*\n\t\tif \(metaRouterEnabled\(\)\) \{\s+try \{\s+await settleWithin\(\s+fillPullOutcomes\(/u,
		);
		expect(block).toContain("CLIENT_PULLS_WAIT_MS,");
	});
});

// ── The weekly note everywhere ──

function gitRepo(path: string): string {
	mkdirSync(path, { recursive: true });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: path, stdio: "pipe" });
	git("init", "-q", "-b", "main");
	git("config", "user.name", "Test");
	git("config", "user.email", "test@example.com");
	writeFileSync(join(path, "README.md"), "# app\n");
	git("add", "README.md");
	git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
	return realpathSync(path);
}

/** A note not shown yet for the repository whose queue is `dir`: its table changed this week. */
function noteFor(dir: string): string {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "queue.json"), JSON.stringify({ version: 2, tasks: [] }));
	const table = buildRouterTable({
		projectKey: PROJECT,
		local: runs([RELAY, CLAUDE], 6),
		shared: [],
		now: NOW,
		arch: ARCH,
	});
	const note = makeWeeklyNote({ agentDir, queueDir: dir, table, now: Date.now() - DAY });
	if (!note) throw new Error("no note was made");
	return note.text;
}

async function post<T>(panel: WindowPanel, path: string, body: unknown): Promise<{ status: number; value: T }> {
	const response = await fetch(`http://127.0.0.1:${panel.port}${path}`, {
		method: "POST",
		headers: { cookie: panel.cookie, origin: `http://127.0.0.1:${panel.port}`, "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	return { status: response.status, value: (await response.json()) as T };
}

describe("the weekly note in the chat, the Relay window and the panel (D-101, amended 25 Oct 2026)", () => {
	it("is shown once across all of them, and not at all while the router is off", async () => {
		const repo = gitRepo(join(root, "app"));
		const identity = await resolveRepoIdentity(repo);
		const here = queueDirFor(join(agentDir, "supervisor"), identity);
		const hereText = noteFor(here);
		const otherText = noteFor(repositoryDir(agentDir, "acme/other"));

		// Off (on by default since decision 10, so said here): nothing is read or marked.
		open = await startWindowPanel(root, { cwd: repo, env: { RELAY_META_ROUTER: "0" } });
		expect((await post<PanelLearnedNotes>(open, "/api/learned-notes", {})).value).toEqual({ notes: [] });
		expect((await post<PanelLearnedNotes>(open, "/api/learned-notes", { path: repo })).value).toEqual({ notes: [] });
		const unmarked = JSON.parse(readFileSync(notesPath(here), "utf8")) as { notes: Array<{ shownAt?: string }> };
		expect(unmarked.notes.every((note) => note.shownAt === undefined)).toBe(true);
		await open.panel.close();

		open = await startWindowPanel(root, { cwd: repo, env: { RELAY_META_ROUTER: "1" } });
		// The window asks for its project's note: given once.
		expect((await post<PanelLearnedNotes>(open, "/api/learned-notes", { path: repo })).value).toEqual({
			notes: [{ project: "app", text: hereText }],
		});
		expect((await post<PanelLearnedNotes>(open, "/api/learned-notes", { path: repo })).value).toEqual({ notes: [] });
		// So the chat starting there shows nothing.
		expect(await takeLearnedNote({ cwd: repo, agentDir })).toBeUndefined();
		// The panel asks for every repository's: only the one not shown yet.
		expect((await post<PanelLearnedNotes>(open, "/api/learned-notes", {})).value).toEqual({
			notes: [{ project: "acme/other", text: otherText }],
		});
		expect((await post<PanelLearnedNotes>(open, "/api/learned-notes", {})).value).toEqual({ notes: [] });
		expect((await post<{ error: string }>(open, "/api/learned-notes", { path: "app" })).status).toBe(400);
	});

	it("shows on the window's Home for its project, once", async () => {
		const repo = gitRepo(join(root, "app"));
		const text = noteFor(queueDirFor(join(agentDir, "supervisor"), await resolveRepoIdentity(repo)));
		open = await startWindowPanel(root, { cwd: repo, env: { RELAY_META_ROUTER: "1" } });
		const page = await openWindow({ port: open.port, cookie: open.cookie, route: "home" });
		try {
			await page.until((shown) => shown.includes(text), 15_000);
			expect(page.requests).toContainEqual({ method: "POST", path: "learned-notes", body: { path: repo } });
		} finally {
			page.close();
		}
		const again = await openWindow({ port: open.port, cookie: open.cookie, route: "home" });
		try {
			await again.until((shown) => shown.includes("Needs you"), 15_000);
			await again.idle();
			expect(again.requests.some((each) => each.path === "learned-notes")).toBe(true);
			expect(again.text()).not.toContain("What Relay learned this week");
		} finally {
			again.close();
		}
	});

	it("shows on the panel's Overview for every repository, once", async () => {
		const text = noteFor(queueDir);
		open = await startWindowPanel(root, { env: { RELAY_META_ROUTER: "1" } });
		const page = await openPanel({
			port: open.port,
			cookie: open.cookie,
			hash: "#/overview",
			ready: (view) => view.textContent.includes("Overview"),
		});
		try {
			await page.idle();
			expect(page.view.textContent).toContain("Learned this week");
			expect(page.view.textContent).toContain(`${PROJECT} · ${text}`);
		} finally {
			page.close();
		}
		const again = await openPanel({
			port: open.port,
			cookie: open.cookie,
			hash: "#/overview",
			ready: (view) => view.textContent.includes("Overview"),
		});
		try {
			await again.idle();
			expect(again.view.textContent).not.toContain("Learned this week");
		} finally {
			again.close();
		}
	});
});
