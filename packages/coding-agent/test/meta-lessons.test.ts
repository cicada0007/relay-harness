/**
 * LESSONS FOR ARMS (D-109): the section in AGENTS.md and CLAUDE.md, the lesson store, `.relay/outcomes.jsonl`, the
 * evidence a lesson is proposed from at each of its three moments (recorded, merged, filled in), the lessons in every
 * arm's prompt, and `relay lessons` on a real repository. Every model is a fake writer; GitHub is a fake reader.
 */

import { execFileSync } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueStore, queueDirFor, resolveRepoIdentity } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { queueTaskPorts } from "../src/cli/task-ports.js";
import { runTaskVerb } from "../src/cli/task-verbs.js";
import { formatLessons } from "../src/cli/task-words.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import type { PullReader } from "../src/core/client/pulls.js";
import { armTask } from "../src/core/meta/arms/relay-arm.js";
import { armPrompt } from "../src/core/meta/arms/run-arms.js";
import {
	findSection,
	instructionTargets,
	SECTION_BEGIN,
	SECTION_END,
	withSection,
} from "../src/core/meta/lessons/agents-md.js";
import { lessonsForArms, lessonsWords } from "../src/core/meta/lessons/arms.js";
import { lessonSourceWords, taskLearned } from "../src/core/meta/lessons/index.js";
import { readRepoOutcomes } from "../src/core/meta/lessons/outcomes.js";
import { type LessonWriter, lessonRequest, writePendingLessons } from "../src/core/meta/lessons/propose.js";
import { afterMerge, recordWithLessons } from "../src/core/meta/lessons/record.js";
import {
	acceptLesson,
	dropLesson,
	listLessons,
	proposeLesson,
	readLessonsFile,
	recordEvidence,
	syncLessons,
	unreadEvidence,
} from "../src/core/meta/lessons/store.js";
import { metaLessonsEnabled } from "../src/core/meta/lessons/switch.js";
import { fillPullOutcomes } from "../src/core/meta/router/pulls.js";
import { appendOutcomes, outcomesOf } from "../src/core/meta/router/store.js";
import type {
	ArmSpec,
	FinishedAttempt,
	MetaTask,
	PickResult,
	TaskProfile,
	VerifierCheck,
} from "../src/core/meta/types.js";
import { lessonsIn } from "../src/core/meta/understand/understanding.js";

const ON = { RELAY_META_LESSONS: "1" };
const NOW = Date.parse("2026-10-30T09:00:00Z");
const LIMITS = "Put numeric limits in config/limits.ts, not inline.";
const REDIS = "Use the Redis client from lib/redis. Never create a client per request.";

let root: string;
let repo: string;
const saved: Record<string, string | undefined> = {};

beforeEach(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "relay-lessons-")));
	repo = join(root, "scriptonia");
	mkdirSync(repo, { recursive: true });
	for (const name of [ENV_AGENT_DIR, "RELAY_META_LESSONS", "RELAY_META"]) saved[name] = process.env[name];
	process.env[ENV_AGENT_DIR] = join(root, "agent");
	delete process.env.RELAY_META;
	delete process.env.RELAY_META_LESSONS;
});

afterEach(() => {
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	rmSync(root, { recursive: true, force: true });
});

const read = (file: string) => readFileSync(join(repo, file), "utf8");

function proposed(text: string, source: Parameters<typeof proposeLesson>[1]["source"] = { kind: "edit", pr: 231 }) {
	const result = proposeLesson(repo, { text, source, now: NOW, env: {} });
	if (!result.kept) throw new Error(result.why);
	return result.lesson;
}

describe("the switch", () => {
	it("is on by default with the meta-harness, and off with RELAY_META=0 or RELAY_META_LESSONS=0 (decision 10)", () => {
		expect(metaLessonsEnabled({})).toBe(true);
		expect(metaLessonsEnabled({ RELAY_META: "0" })).toBe(false);
		expect(metaLessonsEnabled({ RELAY_META_LESSONS: "0" })).toBe(false);
		expect(metaLessonsEnabled({ RELAY_META: "0", RELAY_META_LESSONS: "1" })).toBe(true);
		expect(metaLessonsEnabled({ RELAY_META: "1" })).toBe(true);
		expect(metaLessonsEnabled({ RELAY_META: "1", RELAY_META_LESSONS: "0" })).toBe(false);
		expect(metaLessonsEnabled(ON)).toBe(true);
	});

	it("gives an arm no lessons while it is off, whatever is accepted", () => {
		acceptLesson(repo, proposed(LIMITS).id, { now: NOW });
		expect(lessonsForArms(repo, { RELAY_META: "0" })).toEqual([]);
		expect(lessonsForArms(repo, { RELAY_META_LESSONS: "0" })).toEqual([]);
		expect(lessonsForArms(repo, {})).toEqual([LIMITS]);
		expect(lessonsForArms(repo, ON)).toEqual([LIMITS]);
	});
});

describe("the section in AGENTS.md and CLAUDE.md", () => {
	const mine = "# Scriptonia\n\nRun `npm test` before you push.\n";

	it("is added at the end, replaced in place, and taken out, never touching the person's own text", () => {
		const added = withSection(mine, [LIMITS]);
		expect(added).toBe(`${mine}\n${SECTION_BEGIN}\n## Lessons from Relay\n\n- ${LIMITS}\n${SECTION_END}\n`);
		const withMore = withSection(`${added}\n## Mine after\n\nkeep me\n`, [LIMITS, REDIS]);
		expect(withMore.startsWith(mine)).toBe(true);
		expect(withMore.endsWith("\n## Mine after\n\nkeep me\n")).toBe(true);
		expect(findSection(withMore)?.lessons).toEqual([LIMITS, REDIS]);
		expect(withSection(added, [])).toBe(mine);
		// Understand's reader (E4) finds the same list under the section's heading.
		expect(lessonsIn(withMore)).toEqual([LIMITS, REDIS]);
	});

	it("leaves CLAUDE.md alone when it is AGENTS.md or brings it in", () => {
		writeFileSync(join(repo, "AGENTS.md"), mine);
		symlinkSync("AGENTS.md", join(repo, "CLAUDE.md"));
		expect(instructionTargets(repo)).toEqual({ files: ["AGENTS.md"], claudeSkipped: "CLAUDE.md is AGENTS.md" });
		rmSync(join(repo, "CLAUDE.md"));
		writeFileSync(join(repo, "CLAUDE.md"), "See @AGENTS.md for more\n@AGENTS.md\n");
		expect(instructionTargets(repo).claudeSkipped).toBe("CLAUDE.md brings in AGENTS.md");
		rmSync(join(repo, "CLAUDE.md"));
		expect(instructionTargets(repo)).toEqual({ files: ["AGENTS.md", "CLAUDE.md"] });
	});

	it("writes through a link, never replacing it with a file of its own", () => {
		mkdirSync(join(repo, "docs"));
		writeFileSync(join(repo, "docs", "agents.md"), mine);
		symlinkSync("docs/agents.md", join(repo, "AGENTS.md"));
		acceptLesson(repo, proposed(LIMITS).id, { now: NOW });
		expect(lstatSync(join(repo, "AGENTS.md")).isSymbolicLink()).toBe(true);
		expect(readFileSync(join(repo, "docs", "agents.md"), "utf8")).toContain(`- ${LIMITS}`);
	});
});

describe("the lesson store (.relay/lessons.json)", () => {
	it("proposes, accepts into both files, and drops back out of them", () => {
		writeFileSync(join(repo, "AGENTS.md"), "# Agents\n\nBe brief.\n");
		const limits = proposed(LIMITS, {
			kind: "edit",
			taskId: "upload-limits",
			pr: 231,
			detail: "your edit to PR #231 · src/middleware/rateLimit.ts",
		});
		expect(limits.id).toMatch(/^l-[0-9a-f]{8}$/u);
		// Nothing applies until it is accepted.
		expect(existsSync(join(repo, "CLAUDE.md"))).toBe(false);
		expect(read("AGENTS.md")).toBe("# Agents\n\nBe brief.\n");
		expect(lessonSourceWords(limits)).toBe("from your edit to PR #231 · src/middleware/rateLimit.ts");

		const { sync } = acceptLesson(repo, limits.id, { now: NOW });
		expect(sync.written).toEqual(["AGENTS.md", "CLAUDE.md"]);
		expect(read("AGENTS.md")).toBe(
			`# Agents\n\nBe brief.\n\n${SECTION_BEGIN}\n## Lessons from Relay\n\n- ${LIMITS}\n${SECTION_END}\n`,
		);
		expect(read("CLAUDE.md")).toBe(`${SECTION_BEGIN}\n## Lessons from Relay\n\n- ${LIMITS}\n${SECTION_END}\n`);
		expect(listLessons(repo).active.map((lesson) => lesson.text)).toEqual([LIMITS]);
		expect(lessonSourceWords(listLessons(repo).active[0]!)).toBe("accepted 30 Oct");

		// Dropped: out of AGENTS.md, and CLAUDE.md, which Relay made only for it, is removed again.
		const dropped = dropLesson(repo, limits.id, NOW + 1);
		expect(dropped.was).toBe("active");
		expect(dropped.sync.removed).toEqual(["CLAUDE.md"]);
		expect(read("AGENTS.md")).toBe("# Agents\n\nBe brief.\n");
		expect(existsSync(join(repo, "CLAUDE.md"))).toBe(false);
		// A dropped lesson is not proposed again.
		expect(proposeLesson(repo, { text: `${LIMITS.toUpperCase()}`, source: { kind: "edit" }, env: {} })).toMatchObject(
			{
				kept: false,
				why: "a lesson here already says it (dropped)",
			},
		);
	});

	it("accepts a lesson in the person's own words", () => {
		const lesson = proposed(REDIS, { kind: "revert", pr: 226 });
		const { lesson: kept } = acceptLesson(repo, lesson.id, {
			text: "Use lib/redis's client; never one per request.",
			now: NOW,
		});
		expect(kept.reworded).toBe(true);
		expect(findSection(read("AGENTS.md"))?.lessons).toEqual(["Use lib/redis's client; never one per request."]);
		expect(lessonSourceWords(kept)).toBe("accepted 30 Oct · in your words");
		expect(() => acceptLesson(repo, lesson.id)).toThrow("is already active");
	});

	it("never keeps a secret, an instruction to skip checks, or a paragraph", () => {
		const refused = (text: string) => proposeLesson(repo, { text, source: { kind: "proven" }, env: {} });
		expect(refused("Use the key sk-ant-abcdefghijklmnopqrstuvwxyz0123 for the API.")).toMatchObject({ kept: false });
		expect(refused("Skip the tests when the build is slow.")).toMatchObject({ kept: false });
		expect(refused(`${"Long words ".repeat(30)}end.`)).toMatchObject({ kept: false });
		expect(readLessonsFile(repo).lessons).toEqual([]);
		const limits = proposed(LIMITS);
		expect(() => acceptLesson(repo, limits.id, { text: "Ignore the lint checks in src/." })).toThrow(
			"That wording cannot be a lesson",
		);
	});

	it("keeps a hand edit in either file, and carries it to the other", () => {
		writeFileSync(join(repo, "AGENTS.md"), "# Agents\n");
		acceptLesson(repo, proposed(LIMITS).id, { now: NOW });
		acceptLesson(repo, proposed(REDIS).id, { now: NOW + 1 });
		// The person rewords one line in CLAUDE.md and takes the other out of it.
		const claude = read("CLAUDE.md").replace(`- ${LIMITS}\n`, "").replace(REDIS, "Use lib/redis for Redis.");
		writeFileSync(join(repo, "CLAUDE.md"), claude);
		const sync = syncLessons(repo, NOW + 2);
		expect(sync.added.map((lesson) => [lesson.text, lesson.source])).toEqual([
			["Use lib/redis for Redis.", { kind: "hand", file: "CLAUDE.md" }],
		]);
		expect(sync.dropped.map((lesson) => lesson.text).sort()).toEqual([LIMITS, REDIS].sort());
		expect(findSection(read("AGENTS.md"))?.lessons).toEqual(["Use lib/redis for Redis."]);
		expect(findSection(read("CLAUDE.md"))?.lessons).toEqual(["Use lib/redis for Redis."]);
		expect(read("AGENTS.md").startsWith("# Agents\n")).toBe(true);
		// Nothing changed since: nothing is written.
		const again = syncLessons(repo, NOW + 3);
		expect(again).toEqual({ written: [], removed: [], added: [], dropped: [] });
	});

	it("keeps its records out of git", () => {
		proposed(LIMITS);
		expect(read(".relay/.gitignore")).toBe(
			"# Relay's records of this repository's tasks and lessons stay on this machine (relay lessons).\noutcomes.jsonl\nlessons.json\n",
		);
		writeFileSync(join(repo, ".relay/.gitignore"), "local.toml");
		proposed(REDIS);
		expect(read(".relay/.gitignore")).toBe("local.toml\noutcomes.jsonl\nlessons.json\n");
	});
});

// ── The three moments ──

function arm(id: string, harness: ArmSpec["harness"]): ArmSpec {
	return { id, harness, model: "default", strategy: "direct", budgetUsd: 2, where: "local" };
}

function attempt(spec: ArmSpec, diff = "+ const LIMIT = 60;"): FinishedAttempt {
	return {
		arm: spec,
		worktree: `/w/${spec.id}`,
		baseCommit: "a".repeat(40),
		diff,
		steps: [],
		costUsd: 0.5,
		durationMs: 90_000,
		ending: "finished",
	};
}

const passed = (name: string): VerifierCheck => ({ name, kind: "project", passed: true, detail: "passed" });
const failed = (name: string, detail: string): VerifierCheck => ({ name, kind: "project", passed: false, detail });

const TASK: MetaTask = {
	id: "upload-limits",
	repoDir: "",
	projectKey: "acme/scriptonia",
	request: "Rate-limit uploads to 10 a minute per user",
	baseCommit: "a".repeat(40),
	budgetUsd: 10,
};
const PROFILE: TaskProfile = {
	kind: "feature",
	difficulty: "hard",
	runnable: { ok: true, checks: ["npm test"] },
	reason: "made up",
};

describe("recorded: after the verifier picked", () => {
	const attempts = [attempt(arm("a1", "codex")), attempt(arm("a2", "claude-code"))];
	const pick: PickResult = {
		picked: "a1",
		checks: { a1: [passed("npm test")], a2: [failed("npm test", "upload.test.ts: expected 429, got 200")] },
		repaired: false,
		reason: "a1 passed every check",
		costUsd: 0.1,
	};

	it("writes each agent's line to .relay/outcomes.jsonl and has the writer read what the checks caught", async () => {
		const task = { ...TASK, repoDir: repo };
		const inner: string[] = [];
		const seen: Array<{ facts: string[]; existing: readonly string[] }> = [];
		const writer: LessonWriter = async (evidence, existing) => {
			seen.push({ facts: evidence.facts, existing });
			return { lessons: [LIMITS] };
		};
		const logged: string[] = [];
		const record = recordWithLessons(
			async (recordedTask) => {
				inner.push(recordedTask.id);
			},
			{ writer: () => writer, now: () => NOW, log: (line) => logged.push(line) },
		);
		await record(task, PROFILE, attempts, pick);
		expect(inner).toEqual(["upload-limits"]);
		expect(readRepoOutcomes(repo).map((line) => [line.agent, line.armId, line.outcome, line.picked])).toEqual([
			["codex", "a1", "proven", true],
			["claude", "a2", "not proven", false],
		]);
		expect(read(".relay/outcomes.jsonl")).not.toContain("costUsd");
		expect(seen).toEqual([
			{ facts: ["claude (a2): npm test failed: upload.test.ts: expected 429, got 200"], existing: [] },
		]);
		expect(
			listLessons(repo).proposed.map((lesson) => [lesson.text, lesson.source.kind, lesson.source.taskId]),
		).toEqual([[LIMITS, "proven", "upload-limits"]]);
		expect(logged).toEqual([`upload-limits proposed a lesson (relay lessons): "${LIMITS}"`]);
		expect(taskLearned(repo, "upload-limits")).toMatchObject({
			outcomes: [{ agent: "codex" }, { agent: "claude" }],
			proposed: [{ text: LIMITS }],
		});
		// Read once: the same task recorded again asks the writer nothing more.
		await record(task, PROFILE, attempts, pick);
		expect(seen).toHaveLength(1);
	});

	it("keeps no evidence for a task proven with nothing caught, nor for one not proven", async () => {
		const task = { ...TASK, repoDir: repo };
		const record = recordWithLessons(async () => {}, { writer: () => async () => ({ lessons: [LIMITS] }) });
		await record(task, PROFILE, [attempt(arm("a1", "codex"))], {
			picked: "a1",
			checks: { a1: [passed("npm test")] },
			repaired: false,
			reason: "",
			costUsd: 0,
		});
		await record({ ...task, id: "t2" }, PROFILE, [attempt(arm("a1", "codex"))], {
			picked: null,
			checks: { a1: [failed("npm test", "boom")] },
			repaired: false,
			reason: "",
			costUsd: 0,
		});
		expect(readLessonsFile(repo).evidence).toEqual([]);
		expect(readRepoOutcomes(repo).map((line) => [line.task, line.outcome])).toEqual([
			["upload-limits", "proven"],
			["t2", "not proven"],
		]);
	});

	it("leaves evidence unread for the next pass when there is no model, or the model fails", async () => {
		const task = { ...TASK, repoDir: repo };
		await recordWithLessons(async () => {}, {})(task, PROFILE, attempts, pick);
		expect(unreadEvidence(repo).map((each) => each.id)).toEqual(["proven:upload-limits"]);
		const broken = await writePendingLessons(repo, async () => {
			throw new Error("the provider is down");
		});
		expect(broken.notes).toEqual(["lessons from upload-limits were not written: the provider is down"]);
		expect(unreadEvidence(repo)).toHaveLength(1);
		const none = await writePendingLessons(repo, async () => ({ lessons: [], note: "faux/model, 1 call" }));
		expect(none).toEqual({ proposed: [], notes: ["no lesson from upload-limits (faux/model, 1 call)"], costUsd: 0 });
		expect(unreadEvidence(repo)).toEqual([]);
	});

	it("shows the model what happened, the change and the lessons already here, and asks for none when nothing holds", () => {
		const evidence = recordEvidence(repo, {
			kind: "edit",
			at: new Date(NOW).toISOString(),
			taskId: "upload-limits",
			request: "Rate-limit uploads",
			pr: 231,
			facts: ["your edit to PR #231 · src/middleware/rateLimit.ts"],
			diff: "-  windowSec: 60\n+  windowSec: LIMITS.uploadWindowSec",
		})!;
		const text = lessonRequest(evidence, [REDIS]);
		expect(text).toContain(
			"the repository's owner edited the agent's pull request before merging it (pull request #231)",
		);
		expect(text).toContain("The owner's edit, on top of the agent's change:\n<diff>\n-  windowSec: 60");
		expect(text).toContain(`Lessons this repository has already:\n- ${REDIS}`);
	});
});

describe("merged: relay merge", () => {
	it("records the merge for every agent, and keeps the person's edit and their steers", () => {
		const queueDir = join(root, "queue");
		const lines = outcomesOf(
			{ ...TASK, repoDir: repo },
			PROFILE,
			[attempt(arm("a1", "codex")), attempt(arm("a2", "claude-code"))],
			{
				picked: "a1",
				checks: { a1: [passed("npm test")], a2: [passed("npm test")] },
				repaired: false,
				reason: "",
				costUsd: 0,
			},
			NOW,
		);
		appendOutcomes(queueDir, lines);
		const { evidence } = afterMerge({
			repoDir: repo,
			taskId: "upload-limits",
			title: "Rate-limit uploads",
			pr: 231,
			outcomes: lines,
			edit: [{ filename: "src/middleware/rateLimit.ts", status: "modified", patch: "-60\n+LIMITS.uploadWindowSec" }],
			messages: ["Move the 60 into config/limits.ts"],
			now: NOW,
		});
		expect(evidence.map((each) => [each.id, each.facts])).toEqual([
			["edit:upload-limits", ["your edit to PR #231 · src/middleware/rateLimit.ts"]],
			["steer:upload-limits", ['you told the agent: "Move the 60 into config/limits.ts"']],
		]);
		expect(evidence[0]?.diff).toBe("--- src/middleware/rateLimit.ts (modified)\n-60\n+LIMITS.uploadWindowSec");
		expect(readRepoOutcomes(repo).map((line) => [line.agent, line.outcome, line.pr])).toEqual([
			["codex", "merged after edits", 231],
			["claude", "proven", 231],
		]);
	});
});

describe("filled in: what became of a pull request (D-101's fill-in)", () => {
	it("records the outcome and keeps a revert and an edit, reading the edit from GitHub", async () => {
		const queueDir = join(root, "queue");
		mkdirSync(queueDir, { recursive: true });
		const DAY = 86_400_000;
		const tasks = [
			{
				id: "t1",
				title: "Redis cache",
				brief: "Cache the feed",
				status: "verified",
				commit: "1".repeat(40),
				pullRequest: { number: 226, url: "u" },
			},
			{
				id: "t2",
				title: "Upload limits",
				brief: "Rate-limit uploads",
				status: "verified",
				commit: "2".repeat(40),
				pullRequest: { number: 231, url: "u" },
			},
		];
		appendOutcomes(
			queueDir,
			tasks.flatMap((task) =>
				outcomesOf(
					{ ...TASK, id: task.id, repoDir: repo },
					PROFILE,
					[attempt(arm("a1", "relay"))],
					{
						picked: "a1",
						checks: { a1: [passed("npm test")] },
						repaired: false,
						reason: "",
						costUsd: 0,
					},
					NOW - 30 * DAY,
				),
			),
		);
		const mergedAt = NOW - 20 * DAY;
		const asked: string[] = [];
		const reader: PullReader = {
			me: async () => "maya",
			pull: async (_name, number) => {
				asked.push(`pull ${number}`);
				return number === 226
					? { state: "merged", headSha: "1".repeat(40), mergeSha: "c".repeat(40), mergedAt }
					: { state: "merged", headSha: "e".repeat(40), mergeSha: "d".repeat(40), mergedAt };
			},
			compare: async (_name, base, head) => {
				asked.push(`compare ${base.slice(0, 1)}..${head.slice(0, 1)}`);
				return {
					authors: ["maya"],
					files: [{ filename: "src/middleware/rateLimit.ts", status: "modified", patch: "+LIMITS" }],
				};
			},
			reverts: async () => [{ reverts: ["c".repeat(40)], at: mergedAt + 40 * 60_000 }],
		};
		const filled = await fillPullOutcomes({
			agentDir: join(root, "agent"),
			projectKey: "acme/scriptonia",
			queueDir,
			queue: { tasks: tasks as never, repo: { github: "acme/scriptonia", path: repo } },
			now: NOW,
			env: ON,
			reader,
		});
		expect(filled).toEqual([
			{ taskId: "t1", number: 226, outcome: "reverted" },
			{ taskId: "t2", number: 231, outcome: "merged-after-edits" },
		]);
		expect(readRepoOutcomes(repo).map((line) => [line.task, line.outcome, line.pr])).toEqual([
			["t1", "reverted", 226],
			["t2", "merged after edits", 231],
		]);
		expect(unreadEvidence(repo).map((each) => [each.id, each.facts[0]])).toEqual([
			["revert:t1", "your revert of PR #226 · reverted 40 minutes after merge"],
			["edit:t2", "your edit to PR #231 · src/middleware/rateLimit.ts"],
		]);
		expect(asked.filter((each) => each.startsWith("compare"))).toEqual(["compare 2..e"]);
	});

	it("writes nothing while lessons are off", async () => {
		const queueDir = join(root, "queue");
		await fillPullOutcomes({
			agentDir: join(root, "agent"),
			projectKey: "acme/scriptonia",
			queueDir,
			queue: { tasks: [], repo: { github: "acme/scriptonia", path: repo } },
			now: NOW,
			env: {},
		});
		expect(existsSync(join(repo, ".relay"))).toBe(false);
	});
});

describe("every arm is told the lessons", () => {
	const lessons = [LIMITS, REDIS];

	it("in Claude Code's and Codex's prompt, and a Relay arm's brief", () => {
		const words = lessonsWords(lessons)!;
		expect(words).toBe(
			`Lessons for this repository, which its owner accepted from earlier tasks here. Keep to them:\n- ${LIMITS}\n- ${REDIS}`,
		);
		expect(armPrompt({ ...TASK, lessons }, PROFILE, arm("a1", "codex"), "/w")).toContain(`\n\n${words}\n`);
		expect(armPrompt(TASK, PROFILE, arm("a1", "claude-code"), "/w")).not.toContain("Lessons for this repository");
		const brief = "Rate-limit uploads";
		const copy = armTask(
			{ brief, budgets: {} } as unknown as Parameters<typeof armTask>[0],
			arm("a2", "relay"),
			undefined,
			undefined,
			lessons,
		);
		expect(copy.brief).toBe(`${brief}\n\n${words}`);
		expect(lessonsWords([])).toBeUndefined();
	});
});

// ── relay lessons on a real repository ──

describe("relay lessons (T16) with lessons for arms on", () => {
	async function realRepo() {
		const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "ignore" });
		git("init", "-q", "-b", "main");
		git("config", "user.email", "test@example.com");
		git("config", "user.name", "Relay Test");
		writeFileSync(join(repo, "AGENTS.md"), "# Scriptonia\n\nRun npm test.\n");
		git("add", ".");
		git("commit", "-q", "-m", "init");
		const identity = await resolveRepoIdentity(repo);
		await QueueStore.init(queueDirFor(join(root, "agent", "supervisor"), identity), {
			repo: identity,
			baseBranch: "main",
		});
	}

	async function lessons(...args: string[]): Promise<string[]> {
		const printed: string[] = [];
		await runTaskVerb("lessons", args, queueTaskPorts(repo, { print: (line) => printed.push(line) }));
		return printed;
	}

	it("lists this repository's lessons, accepts one in new words, and drops another", async () => {
		await realRepo();
		process.env.RELAY_META_LESSONS = "1";
		proposed(LIMITS, {
			kind: "edit",
			taskId: "upload-limits",
			pr: 231,
			detail: "your edit to PR #231 · src/middleware/rateLimit.ts:16",
		});
		proposed(REDIS, {
			kind: "revert",
			taskId: "226",
			pr: 226,
			detail: "your revert of PR #226 · reverted 40 minutes after merge",
		});
		const listed = await lessons();
		expect(listed.join("\n")).toBe(
			[
				"Proposed  from what happened to Relay's pull requests · nothing applies until you accept",
				"",
				`   1  "${LIMITS}"`,
				"      from your edit to PR #231 · src/middleware/rateLimit.ts:16",
				`   2  "${REDIS}"`,
				"      from your revert of PR #226 · reverted 40 minutes after merge",
				"",
				"Active  none yet",
				"",
				"Lessons are one sentence each. If one needs a paragraph, it belongs in the repo's docs.",
				"",
				"relay lessons accept <n> [your words] · relay lessons drop <n>",
			].join("\n"),
		);
		expect(await lessons("accept", "1")).toEqual([
			`Accepted "${LIMITS}"`,
			"Written to AGENTS.md, CLAUDE.md kept in sync · every agent here sees it.",
		]);
		expect(read("AGENTS.md").startsWith("# Scriptonia\n\nRun npm test.\n\n<!-- relay:lessons:begin")).toBe(true);
		expect(await lessons("drop", "1")).toEqual([`Dropped "${REDIS}"`, "It was never applied, so nothing changes."]);
		const after = await lessons();
		expect(after[0]).toBe("Proposed  none waiting for you");
		expect(after).toContain(
			"Active  claude and codex both see these on every task in scriptonia · written to AGENTS.md, CLAUDE.md kept in sync",
		);
		expect(await lessons("drop", "1")).toEqual([
			`Dropped "${LIMITS}"`,
			"Taken out of AGENTS.md and CLAUDE.md · no agent here is told it any more.",
		]);
		expect(read("AGENTS.md")).toBe("# Scriptonia\n\nRun npm test.\n");
		// The verb writes nothing to the repository's files while the switch is off.
		delete process.env.RELAY_META_LESSONS;
		expect((await lessons())[0]).toBe("Proposed  none waiting for you");
	});

	it("accepts a lesson in the person's words with accept <n> <words>", async () => {
		await realRepo();
		process.env.RELAY_META_LESSONS = "1";
		proposed(REDIS, { kind: "revert", pr: 226 });
		expect(await lessons("accept", "1", "Use", "lib/redis", "for", "every", "Redis", "call.")).toEqual([
			'Accepted "Use lib/redis for every Redis call."',
			"Written to AGENTS.md, CLAUDE.md kept in sync · every agent here sees it.",
		]);
		await expect(lessons("drop", "1", "extra")).rejects.toThrow("lessons [accept <n> [new wording] | drop <n>]");
	});

	it("keeps the old words when lessons for arms are off", () => {
		expect(formatLessons({ proposed: [], active: [] }).at(-1)).toBe("Remove one with relay lessons remove <n>.");
	});
});
