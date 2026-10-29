/**
 * PLAIN WORDS IN THE TERMINAL (the Relay Terminal design guide, build step 2.8).
 *
 * What a person reads says planner, branch, set aside, checks, first try and waiting on you; the code keeps its own
 * names. This renders the lines that changed (`relay --help` and every command's help, the queue's status and plan, a
 * real run's lines, the store's refusals, first run's put-off line) and fails on any engineering word left in them.
 * Flags, setting keys and file names a person types are allowed as they are.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	DEFAULT_SUITABILITY,
	type ModelPolicy,
	outcomeWord,
	QueueStore,
	runSupervisor,
	statusWord,
	type Task,
	type TaskRouter,
	tryWord,
} from "@relay/supervisor";
import { afterEach, describe, expect, it } from "vitest";
import { COMMAND_SPECS, formatCommandHelp, formatTopLevelHelp, HELP_TAGLINE } from "../src/cli/command-registry.js";
import { formatPlan, formatQueueStatus } from "../src/cli/queue-command.js";
import { firstRunPutOffLine } from "../src/modes/interactive/onboarding-steps.js";

/** The words the design guide replaces, and the forms of "attempt 1 of 2" it turns into first try / second try. */
const BANNED =
	/\b(deciders?|worktrees?|parked|parks|gates?|tiers?|routing rows?|policy hash(es)?)\b|\bBLOCKED\.md\b|\battempt \d+ ?(of|\/) ?\d+|Setup put off/giu;

/** What a person types or reads as a name: flags, setting keys and file names. */
const ALLOWED = [
	"--autonomous-gate-timeout-ms",
	"--autonomous-gate-retries",
	"--autonomous-gate",
	"models.tiers.decider",
	"models.tiers.strong",
	"models.tiers.fast",
	"models.tiers",
	"models.deciderShare",
];

function banned(text: string): string[] {
	let cleaned = text;
	for (const allowed of ALLOWED) cleaned = cleaned.replaceAll(allowed, "");
	return [...cleaned.matchAll(BANNED)].map((match) => {
		const at = match.index ?? 0;
		return cleaned.slice(Math.max(0, at - 40), at + match[0].length + 20).replace(/\s+/gu, " ");
	});
}

const dirs: string[] = [];
afterEach(() => {
	while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function task(id: string, status: Task["status"]): Task {
	return {
		id,
		title: `${status} task`,
		status,
		branch: `relay/${id}`,
		attempts: 1,
		maxAttempts: 2,
		history: [],
	} as unknown as Task;
}

describe("plain words in the terminal", () => {
	it("leaves no engineering word in relay --help or any command's help", () => {
		const top = formatTopLevelHelp();
		expect(top.split("\n", 1)[0]).toBe(`relay - ${HELP_TAGLINE}`);
		expect(HELP_TAGLINE).not.toMatch(/Python REPL/u);
		expect(banned(top)).toEqual([]);
		for (const spec of COMMAND_SPECS) {
			expect(banned(formatCommandHelp(spec.path) ?? ""), `relay help ${spec.path.join(" ")}`).toEqual([]);
		}
	});

	it("says a task was set aside, and counts tries in words", () => {
		expect(statusWord("parked")).toBe("set aside");
		expect(statusWord("queued")).toBe("queued");
		expect([1, 2, 3, 11].map(tryWord)).toEqual(["first try", "second try", "third try", "try 11"]);
		expect(outcomeWord("gate_failed")).toBe("a check failed");
		expect(outcomeWord("blocked")).toBe("waiting on you");
		const status = formatQueueStatus({
			name: "acme/lib",
			tasks: (["running", "queued", "verified", "parked"] as const).map((each, index) => task(`t000${index}`, each)),
			pid: 4242,
			heartbeatAgeMs: 1000,
		});
		expect(status[0]).toContain("1 set aside");
		expect(banned(status.join("\n"))).toEqual([]);
	});

	it("prints a plan without tiers or routing rows unless asked", () => {
		const policy: ModelPolicy = {
			tiers: { decider: "faux/decider", strong: "faux/strong", fast: "faux/fast" },
			suitability: DEFAULT_SUITABILITY,
			deciderShare: 0.15,
		};
		const plan = formatPlan(
			[
				{
					key: "a",
					title: "Add repeat",
					brief: "Add repeat",
					files: ["src/repeat.ts"],
					doneCriteria: ["it repeats"],
					profile: {
						size: "S",
						risk: "low",
						kind: "code",
						crossFile: false,
						singleLanguage: true,
						testsExist: true,
					},
					suggestedTier: "fast",
				},
			],
			policy,
			new Map(),
			undefined,
		);
		expect(banned(plan.join("\n"))).toEqual([]);
		expect(plan.join("\n")).not.toMatch(/\brow\b/u);
	});

	it("says first run was put off in plain words", () => {
		expect(firstRunPutOffLine(false)).toBe(
			"No AI connected yet. Type /connect to connect Claude, ChatGPT or an API key.",
		);
		expect(banned(firstRunPutOffLine(true))).toEqual([]);
	});

	it("leaves no engineering word in a run's lines or the queue's refusals", async () => {
		const root = mkdtempSync(join(tmpdir(), "relay-plain-words-"));
		dirs.push(root);
		const repo = join(root, "repo");
		mkdirSync(repo);
		git(repo, "init", "-q", "-b", "main");
		git(repo, "config", "user.email", "relay@example.test");
		git(repo, "config", "user.name", "Relay Test");
		writeFileSync(join(repo, "README.md"), "hello\n");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "init");
		const store = await QueueStore.init(join(root, "state"), {
			repo: { owner: "local", name: "repo", path: repo },
			baseBranch: "main",
		});
		const failing = (await store.addTask({ title: "Never passes", brief: "Never passes" })).task;
		const blocked = (await store.addTask({ title: "Needs a key", brief: "Needs a key" })).task;
		const router: TaskRouter = {
			async route() {
				return {
					route: {
						tier: "fast",
						row: "small-low-risk",
						reviewAtDone: false,
						model: "faux/fast",
						decider: "faux/decider",
						policyVersion: "abc123def456",
						routedAt: 1,
					},
					costUsd: 0,
				};
			},
		};
		const lines: string[] = [];
		await runSupervisor({
			repo,
			store,
			runner: {
				async run({ cwd, task: running }) {
					if (running.id === blocked.id) {
						writeFileSync(join(cwd, "BLOCKED.md"), "The staging API key is not set on this machine.\n");
					} else {
						writeFileSync(join(cwd, "tried.txt"), "tried\n");
					}
					return {};
				},
			},
			router,
			commands: { initialize: [], maintenance: [], gates: ["test -f never.txt"] },
			worktreesDir: join(root, "worktrees"),
			log: (line) => lines.push(line),
		});
		const saved = (await store.read()).tasks;
		expect(saved.map((each) => each.status)).toEqual(["parked", "parked"]);
		expect(lines).toContain(`${failing.id} first try not verified (a check failed); it gets a second try`);
		expect(lines.some((line) => line.startsWith(`${blocked.id} set aside: Waiting on you:`))).toBe(true);
		const refusals: string[] = [];
		await store.retryTask(failing.id);
		await store.retryTask(failing.id).catch((error: unknown) => refusals.push(String(error)));
		expect(refusals).toHaveLength(1);
		const said = [...lines, ...saved.map((each) => each.parkedReason ?? ""), ...refusals].join("\n");
		expect(banned(said)).toEqual([]);
	});
});
