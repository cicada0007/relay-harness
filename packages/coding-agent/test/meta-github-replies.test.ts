/**
 * The GitHub App's replies (D-102's amendment of 30 Oct 2026): what the snapshot's `github` block tells relayevals.com
 * about each task (requirements, approach, proof, stop), the `github.requirements` command that corrects the
 * requirements from a reply on the issue, and the proof events counted through the opt-out outbox. A real queue in a
 * scratch folder, a fake GitHub reader and a fake fleet server; nothing reaches the network or this machine's config.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { QueueStore, type Task } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import { pendingCounts } from "../src/core/counts/sender.js";
import { countTaskMoment, taskSourceOf } from "../src/core/counts/task-moments.js";
import { applyFleetCommand, type FleetCommandDeps, openQueueScope } from "../src/core/fleet/actions.js";
import { runRemoteLoop } from "../src/core/fleet/remote.js";
import { writeRemoteSettings } from "../src/core/fleet/remote-files.js";
import {
	buildFleetSnapshot,
	type FleetCommand,
	type FleetSnapshot,
	type FleetSnapshotServices,
	sanitizeLine,
} from "../src/core/fleet/snapshot.js";
import { applyGitHubRequirementsCommand, readGitHubRequirementsArgs } from "../src/core/meta/github/command.js";
import { changeGitHubTasks, type GitHubTaskRecord, readGitHubTasks } from "../src/core/meta/github/records.js";
import { readFleetGitHub } from "../src/core/meta/github/snapshot.js";
import { GITHUB_TASKS_OFF_MESSAGE } from "../src/core/meta/github/switch.js";
import {
	advanceGitHubTasks,
	correctionBrief,
	type GitHubWork,
	MAX_CORRECTION_PAUSES,
	PAUSED_FOR_CORRECTION,
} from "../src/core/meta/github/worker.js";
import {
	readUnderstanding,
	type StoredUnderstanding,
	saveUnderstanding,
	understandingFile,
} from "../src/core/meta/understand/understanding.js";
import { type ProofLevelRecord, saveProofLevel } from "../src/core/meta/verify/levels.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { AuditLog, panelAuditFile } from "../src/panel/audit.js";
import { PanelState } from "../src/panel/state.js";
import { countInto, stopCounting } from "./counts-helper.js";

const ON = { RELAY_GITHUB_TASKS: "1" };
const REF = `gt_${"c".repeat(24)}`;
const KEY = "octo/app";
const COMMIT = "d".repeat(40);
const clean = sanitizeLine;

interface Scratch {
	root: string;
	agentDir: string;
	home: string;
	repo: string;
	dir: string;
	store: QueueStore;
}

async function scratchQueue(): Promise<Scratch> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-ghr-")));
	const agentDir = join(root, "agent");
	const home = join(agentDir, "supervisor");
	const repo = join(root, "app");
	mkdirSync(repo, { recursive: true });
	const dir = join(home, KEY);
	const store = await QueueStore.init(dir, {
		repo: { owner: "octo", name: "app", path: repo, github: "octo/app" },
		baseBranch: "origin/main",
	});
	return { root, agentDir, home, repo, dir, store };
}

async function addIssueTask(scratch: Scratch): Promise<Task> {
	return (
		await scratch.store.addTask({
			title: "Uploads are not limited",
			brief: "Uploads are not limited\n\nFrom https://github.com/octo/app/issues/12",
			source: { kind: "issue", repo: "octo/app", number: 12, url: "https://github.com/octo/app/issues/12" },
		})
	).task;
}

async function recordTask(scratch: Scratch, task: Task, fields: Partial<GitHubTaskRecord> = {}): Promise<void> {
	const now = Date.now();
	await changeGitHubTasks(scratch.agentDir, (records) => {
		records.unshift({
			ref: REF,
			repo: "octo/app",
			issue: 12,
			by: "maintainer",
			state: "queued",
			receivedAt: now,
			updatedAt: now,
			repoPath: scratch.repo,
			queueKey: KEY,
			taskId: task.id,
			runStartedAt: now,
			...fields,
		});
	});
}

function understanding(task: Task, fields: Partial<StoredUnderstanding> = {}): StoredUnderstanding {
	return {
		version: 1,
		taskId: task.id,
		request: task.brief,
		baseCommit: "e".repeat(40),
		at: new Date(Date.now() - 60_000).toISOString(),
		requirements: [
			{ id: "R1", text: "The 11th POST /api/upload in 60s from one user returns 429" },
			{ id: "R2", text: "The limit is read from src/config/limits.ts", inferred: { source: "upload.ts:31" } },
		],
		assumptions: [],
		lessons: [],
		writtenBy: "understand",
		...fields,
	};
}

/** The queue run's event log, as the meta-harness writes it: the route, the checks and the pick. */
function writeRunEvents(scratch: Scratch, lines: Record<string, unknown>[]): void {
	const run = join(scratch.dir, "runs", "20261030T070000-run1");
	mkdirSync(run, { recursive: true });
	writeFileSync(join(run, "events.jsonl"), `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
}

function provenEvents(task: Task, at = Date.now()): Record<string, unknown>[] {
	const ts = (offset: number) => new Date(at + offset).toISOString();
	return [
		{ type: "attempt.started", taskId: task.id, attempt: 1, ts: ts(0) },
		{
			type: "meta.route",
			taskId: task.id,
			ts: ts(1),
			kind: "feature",
			difficulty: "medium",
			arms: [
				{ id: "a1", harness: "codex", model: "openai-codex/gpt-6.1-sol" },
				{ id: "a2", harness: "relay", model: "anthropic/opus-5.5" },
			],
		},
		{
			type: "meta.checks",
			taskId: task.id,
			ts: ts(2),
			checks: {
				a1: [
					{ name: "npm test", kind: "project", passed: true, detail: "exit 0" },
					{ name: "Test integrity", kind: "integrity", passed: true, detail: "", touched: [] },
					{
						name: "The 11th POST /api/upload in 60s from one user returns 429",
						kind: "requirement",
						passed: true,
						detail: "src/upload.ts returns 429",
						requirement: "R1",
					},
					{
						name: "The limit is read from src/config/limits.ts",
						kind: "requirement",
						passed: null,
						detail: "unsure",
						requirement: "R2",
					},
				],
				a2: [{ name: "npm test", kind: "project", passed: false, detail: "exit 1" }],
			},
		},
		{
			type: "meta.pick",
			taskId: task.id,
			ts: ts(3),
			picked: "a1",
			reason: "a1 passed every check",
			attempts: [
				{ arm: "a1", ending: "finished", picked: true, durationMs: 90_000 },
				{ arm: "a2", ending: "finished", picked: false },
			],
		},
	];
}

/** The fields the site's closed schema takes on a task (relayevals.com `fleetGitHubSchema`), checked here by hand. */
function expectContract(task: Record<string, unknown>): void {
	const allowed = ["ref", "state", "pullRequest", "reason", "requirements", "approach", "proof", "stop"];
	expect(Object.keys(task).every((key) => allowed.includes(key))).toBe(true);
	const requirements = task.requirements as { revision: number; items: Record<string, unknown>[] } | undefined;
	if (requirements) {
		expect(Object.keys(requirements).sort()).toEqual(["items", "revision"]);
		expect(requirements.items.length).toBeLessThanOrEqual(20);
		for (const item of requirements.items) {
			expect(Object.keys(item).every((key) => ["id", "text", "inferred"].includes(key))).toBe(true);
			expect(item.id).toMatch(/^R[1-9][0-9]?$/u);
			expect(String(item.text).length).toBeLessThanOrEqual(300);
		}
	}
	const approach = task.approach as Record<string, unknown> | undefined;
	if (approach) {
		expect(Object.keys(approach).every((key) => ["kind", "difficulty", "agents", "capPct"].includes(key))).toBe(true);
	}
	const proof = task.proof as Record<string, unknown> | undefined;
	if (proof) {
		const keys = [
			"level",
			"commit",
			"by",
			"requirements",
			"checks",
			"testsTouched",
			"notVerified",
			"durationMs",
			"usage5hPct",
		];
		expect(Object.keys(proof).every((key) => keys.includes(key))).toBe(true);
		expect(proof.commit).toMatch(/^[0-9a-f]{40}$/u);
		expect(typeof proof.notVerified).toBe("number");
	}
	const stop = task.stop as Record<string, unknown> | undefined;
	if (stop) expect(Object.keys(stop).every((key) => ["whose", "by", "next"].includes(key))).toBe(true);
}

describe("the replies on each GitHub task", () => {
	let scratch: Scratch;
	beforeEach(async () => {
		scratch = await scratchQueue();
	});
	afterEach(() => rmSync(scratch.root, { recursive: true, force: true }));

	it("say nothing more than before while Understand has kept no requirements, or without a supervisor home", async () => {
		const task = await addIssueTask(scratch);
		await recordTask(scratch, task);
		expect((await readFleetGitHub(scratch.agentDir, clean, scratch.home)).tasks).toEqual([
			{ ref: REF, state: "working" },
		]);
		await saveUnderstanding(scratch.dir, understanding(task));
		expect((await readFleetGitHub(scratch.agentDir, clean)).tasks).toEqual([{ ref: REF, state: "working" }]);
	});

	it("carry Understand's requirements, cleaned, with revision 1 and the approach, while it is worked", async () => {
		const task = await addIssueTask(scratch);
		await recordTask(scratch, task);
		await saveUnderstanding(scratch.dir, understanding(task));
		writeRunEvents(scratch, provenEvents(task).slice(0, 2));
		const [sent] = (await readFleetGitHub(scratch.agentDir, clean, scratch.home)).tasks;
		expect(sent).toEqual({
			ref: REF,
			state: "working",
			requirements: {
				revision: 1,
				items: [
					{ id: "R1", text: clean("The 11th POST /api/upload in 60s from one user returns 429", 300) },
					{ id: "R2", text: clean("The limit is read from src/config/limits.ts", 300), inferred: true },
				],
			},
			approach: { kind: "feature", difficulty: "medium", agents: ["codex", "relay"], capPct: 25 },
		});
		// A path in a requirement never leaves the machine.
		expect(JSON.stringify(sent)).not.toContain("src/config/limits.ts");
		expectContract(sent as unknown as Record<string, unknown>);
	});

	it("send at most 20 requirements, and leave the cap out when no agent runs on a subscription plan", async () => {
		const task = await addIssueTask(scratch);
		await recordTask(scratch, task);
		const many = Array.from({ length: 25 }, (_, index) => ({
			id: `R${index + 1}`,
			text: `Requirement ${index + 1}`,
		}));
		await saveUnderstanding(scratch.dir, understanding(task, { requirements: many }));
		writeRunEvents(scratch, [
			{
				type: "meta.route",
				taskId: task.id,
				kind: "feature",
				difficulty: "Hard Ones",
				arms: [{ id: "a1", harness: "relay", model: "anthropic/opus-5.5" }],
			},
		]);
		const [sent] = (await readFleetGitHub(scratch.agentDir, clean, scratch.home)).tasks;
		expect(sent?.requirements?.items).toHaveLength(20);
		// A word the site's schema would refuse is left out rather than sent.
		expect(sent?.approach).toEqual({ kind: "feature", agents: ["relay"] });
	});

	it("carry the proof with an opened pull request the meta-harness proved: counts and ids, never a check's words", async () => {
		const task = await addIssueTask(scratch);
		await saveUnderstanding(scratch.dir, understanding(task));
		writeRunEvents(scratch, provenEvents(task));
		await scratch.store.update(task.id, (current) => {
			current.status = "verified";
			current.commit = COMMIT;
			current.startedAt = 1_000;
			current.finishedAt = 181_000;
			current.pullRequest = { number: 44, url: "https://github.com/octo/app/pull/44" };
		});
		await recordTask(scratch, task, { state: "opened", pullRequest: "https://github.com/octo/app/pull/44" });
		const [sent] = (await readFleetGitHub(scratch.agentDir, clean, scratch.home)).tasks;
		expect(sent?.proof).toEqual({
			level: "L1",
			commit: COMMIT,
			by: "codex",
			requirements: [
				{ id: "R1", passed: true },
				{ id: "R2", passed: null },
			],
			checks: { passed: 3, failed: 0 },
			testsTouched: 0,
			notVerified: 2,
			durationMs: 180_000,
		});
		expect(JSON.stringify(sent)).not.toContain("exit 0");
		expectContract(sent as unknown as Record<string, unknown>);
	});

	it("say the level the pull request reached, and send no proof the meta-harness did not make", async () => {
		const task = await addIssueTask(scratch);
		await scratch.store.update(task.id, (current) => {
			current.status = "verified";
			current.commit = COMMIT;
			current.pullRequest = { number: 44, url: "https://github.com/octo/app/pull/44" };
		});
		await recordTask(scratch, task, { state: "opened", pullRequest: "https://github.com/octo/app/pull/44" });
		// The queue's own gates verified it: no verifier, no proof on the issue.
		expect((await readFleetGitHub(scratch.agentDir, clean, scratch.home)).tasks[0]?.proof).toBeUndefined();
		writeRunEvents(scratch, provenEvents(task));
		await saveProofLevel(scratch.dir, levelRecord(task.id, "L2"));
		const [sent] = (await readFleetGitHub(scratch.agentDir, clean, scratch.home)).tasks;
		expect(sent?.proof?.level).toBe("L2");
	});

	it("carry an honest stop's side, the closest agent and the one command, and nothing for a task taken off", async () => {
		const task = await addIssueTask(scratch);
		await scratch.store.update(task.id, (current) => {
			current.status = "parked";
			current.parkedReason = "Relay's sandbox has no webkit, so R1 couldn't be reproduced";
			current.stop = {
				cause: "Relay's sandbox has no webkit, so R1 couldn't be reproduced",
				whose: "relay",
				kind: "needs-package",
				next: "@relay retry with webkit",
				branch: "relay/12-codex",
				branches: [
					{ arm: "claude", branch: "relay/12-claude" },
					{ arm: "codex", branch: "relay/12-codex" },
				],
			};
		});
		await recordTask(scratch, task, { state: "stopped", reason: "Relay's sandbox has no webkit" });
		const [sent] = (await readFleetGitHub(scratch.agentDir, clean, scratch.home)).tasks;
		expect(sent?.stop).toEqual({ whose: "relay", by: "codex", next: "@relay retry with webkit" });
		expectContract(sent as unknown as Record<string, unknown>);

		await scratch.store.update(task.id, (current) => {
			current.status = "removed";
		});
		expect((await readFleetGitHub(scratch.agentDir, clean, scratch.home)).tasks[0]?.stop).toBeUndefined();
	});
});

function levelRecord(taskId: string, level: "L1" | "L2" | "L3"): ProofLevelRecord {
	return {
		taskId,
		pullRequest: { number: 44, url: "https://github.com/octo/app/pull/44" },
		level,
		ci: { state: level === "L1" ? "pending" : "passed", total: 1, failing: [], pending: [] },
		ciSettled: level !== "L1",
		approval: { approved: level === "L3", by: [], changesRequested: [], merged: false },
		readAt: new Date().toISOString(),
		since: new Date().toISOString(),
	} as unknown as ProofLevelRecord;
}

function deps(scratch: Scratch, env: NodeJS.ProcessEnv = ON) {
	return { agentDir: scratch.agentDir, home: scratch.home, env };
}

const ARGS = { ref: REF, comment: 9001, by: "maintainer" };

describe("a github.requirements command", () => {
	let scratch: Scratch;
	let task: Task;
	beforeEach(async () => {
		scratch = await scratchQueue();
		task = await addIssueTask(scratch);
	});
	afterEach(() => rmSync(scratch.root, { recursive: true, force: true }));

	it("takes ids only: the task's ref, the comment, and who wrote it", () => {
		expect(readGitHubRequirementsArgs(ARGS)).toEqual(ARGS);
		expect(readGitHubRequirementsArgs({ ...ARGS, text: "R2 is wrong" })).toBe("A GitHub task carries only ids.");
		expect(readGitHubRequirementsArgs({ ...ARGS, comment: 0 })).toBe("The correction names no comment.");
		expect(readGitHubRequirementsArgs({ ...ARGS, by: "not a login" })).toBe(
			"The correction does not say who wrote it.",
		);
	});

	it("is refused with the switch off, for a task this machine does not have, and before any requirements", async () => {
		expect(await applyGitHubRequirementsCommand(ARGS, deps(scratch, {}))).toEqual({
			status: "refused",
			message: GITHUB_TASKS_OFF_MESSAGE,
		});
		expect(await applyGitHubRequirementsCommand(ARGS, deps(scratch))).toMatchObject({
			status: "refused",
			message: "This machine has no such GitHub task.",
		});
		await recordTask(scratch, task);
		expect(await applyGitHubRequirementsCommand(ARGS, deps(scratch))).toEqual({
			status: "refused",
			message: "Relay has not written the requirements of issue #12 yet, so there are none to correct.",
		});
	});

	it("is recorded while the requirements can change, once, and refused in one line once they cannot", async () => {
		await recordTask(scratch, task);
		await saveUnderstanding(scratch.dir, understanding(task));
		expect(await applyGitHubRequirementsCommand(ARGS, deps(scratch))).toEqual({
			status: "applied",
			message: "Relay writes the requirements of issue #12 again with the reply by @maintainer.",
		});
		expect((await readGitHubTasks(scratch.agentDir))[0]?.correction).toMatchObject({
			comment: 9001,
			by: "maintainer",
		});
		const again = await applyGitHubRequirementsCommand({ ...ARGS, comment: 9002 }, deps(scratch));
		expect(again).toMatchObject({ status: "refused" });
		expect(again.message).toContain("still writing the requirements again");
	});

	it("is refused once Relay is verifying, and once the task finished", async () => {
		await recordTask(scratch, task);
		await saveUnderstanding(scratch.dir, understanding(task));
		await scratch.store.update(task.id, (current) => {
			current.status = "running";
		});
		writeRunEvents(scratch, provenEvents(task).slice(0, 3));
		const verifying = await applyGitHubRequirementsCommand(ARGS, deps(scratch));
		expect(verifying).toMatchObject({ status: "refused" });
		expect(verifying.message).toContain("already verifying");
		await changeGitHubTasks(scratch.agentDir, (records) => {
			if (records[0]) records[0].state = "opened";
		});
		expect(await applyGitHubRequirementsCommand(ARGS, deps(scratch))).toEqual({
			status: "refused",
			message: "Relay already finished issue #12, so its requirements can no longer change.",
		});
	});

	it("arrives like every fleet command: control on, and its audit line names the task's ref only", async () => {
		await recordTask(scratch, task);
		await saveUnderstanding(scratch.dir, understanding(task));
		const fleetDeps: FleetCommandDeps = {
			agentDir: scratch.agentDir,
			state: new PanelState(scratch.home),
			settingsManager: SettingsManager.inMemory(),
			audit: new AuditLog(panelAuditFile(scratch.agentDir)),
			controlEnabled: true,
			receivedAt: Date.now(),
			github: deps(scratch),
		};
		const result = await applyFleetCommand(command(), fleetDeps);
		expect(result.status).toBe("applied");
		const audit = readFileSync(panelAuditFile(scratch.agentDir), "utf8");
		expect(audit).toContain("remote.github.requirements");
		expect(audit).toContain(REF);
		expect(audit).not.toContain("9001");
	});
});

let commands = 0;
function command(args: Record<string, unknown> = ARGS): FleetCommand {
	commands++;
	return {
		id: `fc_${(0xabc000 + commands).toString(16).padStart(24, "0")}`,
		createdAt: Date.now(),
		createdBy: "relayevals.com",
		action: "github.requirements",
		args,
	};
}

/** The worker's steps a correction goes through, played by fakes; the queue is real. */
function fakeWork(scratch: Scratch, overrides: Partial<GitHubWork> = {}) {
	const calls = { comments: [] as number[], paused: [] as string[], runs: 0 };
	const work = {
		token: async () => ({ token: "ghs_fake", expiresAt: Date.now() + 3_600_000 }),
		queue: async () => openQueueScope(new PanelState(scratch.home), scratch.agentDir, KEY),
		comment: async (_record: GitHubTaskRecord, comment: number) => {
			calls.comments.push(comment);
			return { author: "maintainer", body: "@relay R2: the limit comes from the environment, not a file" };
		},
		pause: async (_scope: unknown, task: Task, reason: string) => {
			calls.paused.push(`${task.id}: ${reason}`);
		},
		run: async () => {
			calls.runs++;
		},
		running: async () => false,
		...overrides,
	} as unknown as GitHubWork;
	return { work, calls };
}

const advance = (scratch: Scratch, work: GitHubWork) =>
	advanceGitHubTasks({ agentDir: scratch.agentDir, work, wait: true });

describe("carrying out a correction", () => {
	let scratch: Scratch;
	let task: Task;
	beforeEach(async () => {
		scratch = await scratchQueue();
		task = await addIssueTask(scratch);
		await recordTask(scratch, task);
		await saveUnderstanding(scratch.dir, understanding(task, { writtenBy: "person" }));
		mkdirSync(join(scratch.dir, "meta", "arms", task.id), { recursive: true });
		writeFileSync(join(scratch.dir, "meta", "arms", task.id, "plan.json"), "{}\n");
		expect((await applyGitHubRequirementsCommand(ARGS, deps(scratch))).status).toBe("applied");
	});
	afterEach(() => rmSync(scratch.root, { recursive: true, force: true }));

	it("reads the reply into the brief, forgets the old plan and list, starts a run, then reports revision 2", async () => {
		const { work, calls } = fakeWork(scratch);
		await advance(scratch, work);
		expect(calls.comments).toEqual([9001]);
		const brief = (await scratch.store.read()).tasks[0]?.brief;
		expect(brief).toBe(
			correctionBrief(task.brief, "maintainer", "@relay R2: the limit comes from the environment, not a file"),
		);
		expect(existsSync(join(scratch.dir, "meta", "arms", task.id, "plan.json"))).toBe(false);
		expect(existsSync(understandingFile(scratch.dir, task.id))).toBe(false);
		expect(calls.runs).toBe(1);
		expect(calls.paused).toEqual([]);
		// Nothing to report until Understand wrote the list again.
		expect((await readFleetGitHub(scratch.agentDir, clean, scratch.home)).tasks[0]?.requirements).toBeUndefined();

		await saveUnderstanding(
			scratch.dir,
			understanding(task, {
				request: brief ?? "",
				at: new Date(Date.now() + 1_000).toISOString(),
				requirements: [{ id: "R1", text: "The limit is read from RELAY_UPLOAD_LIMIT" }],
			}),
		);
		// The snapshot says the new list with the next revision at once, and the next turn makes it the record's.
		expect((await readFleetGitHub(scratch.agentDir, clean, scratch.home)).tasks[0]?.requirements).toEqual({
			revision: 2,
			items: [{ id: "R1", text: "The limit is read from RELAY_UPLOAD_LIMIT" }],
		});
		await advance(scratch, work);
		const [after] = await readGitHubTasks(scratch.agentDir);
		expect(after?.revision).toBe(2);
		expect(after?.correction).toBeUndefined();
		expect((await readFleetGitHub(scratch.agentDir, clean, scratch.home)).tasks[0]?.requirements?.revision).toBe(2);
		expect(await readUnderstanding(scratch.dir, task.id)).toBeDefined();
	});

	it("pauses an attempt under way, and once more when it went on with its old plan", async () => {
		await scratch.store.update(task.id, (current) => {
			current.status = "running";
		});
		const { work, calls } = fakeWork(scratch);
		await advance(scratch, work);
		expect(calls.paused).toEqual([`${task.id}: ${PAUSED_FOR_CORRECTION}`]);
		expect(calls.runs).toBe(0);
		writeRunEvents(scratch, [
			{
				type: "meta.route",
				taskId: task.id,
				ts: new Date(Date.now() + 5_000).toISOString(),
				resumed: true,
				arms: [{ id: "a1", harness: "codex", model: "gpt" }],
			},
		]);
		for (let turn = 0; turn < MAX_CORRECTION_PAUSES + 2; turn++) await advance(scratch, work);
		expect(calls.paused).toHaveLength(MAX_CORRECTION_PAUSES);
	});

	it("is let go when the attempt reached verifying first, or the task finished, with the revision left as it was", async () => {
		await scratch.store.update(task.id, (current) => {
			current.status = "running";
		});
		const { work } = fakeWork(scratch);
		await advance(scratch, work);
		writeRunEvents(scratch, provenEvents(task).slice(0, 3));
		await advance(scratch, work);
		const [after] = await readGitHubTasks(scratch.agentDir);
		expect(after?.correction).toBeUndefined();
		expect(after?.revision).toBeUndefined();
	});

	it("waits for a reply GitHub could not give yet, and lets go of one it refuses", async () => {
		const flaky = fakeWork(scratch, {
			comment: async () => {
				throw new Error("GitHub is away");
			},
		});
		await advance(scratch, flaky.work);
		expect((await readGitHubTasks(scratch.agentDir))[0]?.correction?.applied).toBeUndefined();
		const { GitHubTaskRefused } = await import("../src/core/meta/github/site.js");
		const refusing = fakeWork(scratch, {
			token: async () => {
				throw new GitHubTaskRefused("relayevals.com no longer has this task for this machine.");
			},
		});
		await advance(scratch, refusing.work);
		expect((await readGitHubTasks(scratch.agentDir))[0]?.correction).toBeUndefined();
	});
});

interface Recorded {
	method: string;
	url: string;
	body: unknown;
}

async function fakeRelay(answer: (index: number) => { status: number; body?: unknown }) {
	const requests: Recorded[] = [];
	const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
		const chunks: Buffer[] = [];
		request.on("data", (chunk: Buffer) => chunks.push(chunk));
		request.on("end", () => {
			const text = Buffer.concat(chunks).toString("utf8");
			const recorded = {
				method: request.method ?? "",
				url: request.url ?? "",
				body: text ? JSON.parse(text) : undefined,
			};
			requests.push(recorded);
			const reply =
				recorded.url === "/api/fleet/sync"
					? answer(requests.filter((r) => r.url === "/api/fleet/sync").length - 1)
					: { status: 404 };
			response.writeHead(reply.status, { "content-type": "application/json" });
			response.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

describe("through the sync loop, with a fake relayevals.com", () => {
	let scratch: Scratch;
	let relay: Awaited<ReturnType<typeof fakeRelay>> | undefined;
	beforeEach(async () => {
		scratch = await scratchQueue();
		await writeRemoteSettings(scratch.agentDir, { enabled: true, control: true });
	});
	afterEach(async () => {
		if (relay) await new Promise((resolve) => relay?.server.close(resolve));
		relay = undefined;
		rmSync(scratch.root, { recursive: true, force: true });
	});

	it("reports the requirements, takes a correction, and reports the corrected list with the next revision", async () => {
		const task = await addIssueTask(scratch);
		await recordTask(scratch, task);
		await saveUnderstanding(scratch.dir, understanding(task));
		const correction = command();
		relay = await fakeRelay((index) =>
			index === 0
				? { status: 200, body: { commands: [correction], nextSyncSeconds: 30 } }
				: { status: 200, body: { commands: [], nextSyncSeconds: 30 } },
		);
		saveRelayAccount(
			{
				server: relay.origin,
				producerId: "p1",
				token: "tok-1",
				githubLogin: "octo",
				linkedAt: "2026-10-30T00:00:00Z",
			},
			relayAccountPath(scratch.agentDir),
		);
		const { work } = fakeWork(scratch, {
			// Understand writes the list again as the run takes the task: what a run does once its brief changed.
			run: async () => {
				const brief = (await scratch.store.read()).tasks[0]?.brief ?? "";
				await saveUnderstanding(
					scratch.dir,
					understanding(task, {
						request: brief,
						at: new Date(Date.now() + 1_000).toISOString(),
						requirements: [{ id: "R1", text: "The limit is read from RELAY_UPLOAD_LIMIT" }],
					}),
				);
			},
		});
		const authStorage = AuthStorage.inMemory();
		const controller = new AbortController();
		let syncs = 0;
		const services: FleetSnapshotServices = {
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			settingsManager: SettingsManager.inMemory(),
			accountPath: relayAccountPath(scratch.agentDir),
			env: ON,
			github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
			discoverDaemons: async () => [],
			state: new PanelState(scratch.home),
		};
		await runRemoteLoop({
			signal: controller.signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services,
			nudges: false,
			github: { work, wait: true },
			sleep: async () => {
				syncs++;
				if (syncs >= 3) controller.abort();
			},
		});
		const snapshots = relay.requests.filter((r) => r.url === "/api/fleet/sync").map((r) => r.body) as FleetSnapshot[];
		expect(snapshots[0]?.github?.tasks[0]?.requirements?.revision).toBe(1);
		expect(snapshots[1]?.acks.map((ack) => [ack.id, ack.status])).toEqual([[correction.id, "applied"]]);
		expect(snapshots.at(-1)?.github?.tasks[0]?.requirements).toEqual({
			revision: 2,
			items: [{ id: "R1", text: "The limit is read from RELAY_UPLOAD_LIMIT" }],
		});
		// The reply's own words stay on this machine: they are in the brief, never in a snapshot.
		expect(JSON.stringify(snapshots)).not.toContain("comes from the environment");
		// And the snapshot as a whole is still the closed shape.
		const built = await buildFleetSnapshot({
			agentDir: scratch.agentDir,
			home: scratch.home,
			services,
			acks: [],
			machine: { controlEnabled: true },
		});
		for (const each of built.github?.tasks ?? []) expectContract(each as unknown as Record<string, unknown>);
	});
});

describe("the proof events", () => {
	let scratch: Scratch;
	let counted: () => string[];
	beforeEach(async () => {
		scratch = await scratchQueue();
		counted = countInto(scratch.agentDir);
	});
	afterEach(() => {
		stopCounting();
		rmSync(scratch.root, { recursive: true, force: true });
	});

	function writeLog(task: Task, lines: Record<string, unknown>[]): void {
		const dir = join(scratch.dir, "tasks", task.id);
		mkdirSync(dir, { recursive: true });
		writeFileSync(
			join(dir, "log.jsonl"),
			`${lines.map((line, index) => JSON.stringify({ seq: index + 1, at: 1_000 + index, taskId: task.id, actor: "relay", ...line })).join("\n")}\n`,
		);
	}

	const moment = (task: Task, type: string, attached = false) =>
		countTaskMoment({ task, event: { type }, queueDir: scratch.dir, agentDir: scratch.agentDir, attached });

	it("say where a task came from: GitHub's, a run the chat holds, or the queue", async () => {
		const task = await addIssueTask(scratch);
		expect(await taskSourceOf(task, { agentDir: scratch.agentDir, attached: false })).toBe("QUEUE");
		expect(await taskSourceOf(task, { agentDir: scratch.agentDir, attached: true })).toBe("CHAT");
		// Matched by its issue before the worker wrote the task's id.
		await recordTask(scratch, task, { taskId: undefined });
		expect(await taskSourceOf(task, { agentDir: scratch.agentDir, attached: true })).toBe("GITHUB");
	});

	it("count a task's first start once, its proof at L1, and an honest stop with its side and said-done", async () => {
		const task = await addIssueTask(scratch);
		writeLog(task, [{ kind: "state", state: "running", attempt: 1 }]);
		await moment(task, "attempt.started", true);
		writeLog(task, [
			{ kind: "state", state: "running", attempt: 1 },
			{ kind: "said", arm: "a1" },
			{ kind: "state", state: "running", attempt: 1 },
		]);
		await moment(task, "attempt.started", true);
		await moment(task, "task.verified", true);
		await moment(task, "task.parked");
		await moment(task, "arm.edit");
		const parked = { ...task, stop: { cause: "no webkit", whose: "relay" as const } };
		await countTaskMoment({
			task: parked,
			event: { type: "task.parked" },
			queueDir: scratch.dir,
			agentDir: scratch.agentDir,
			attached: false,
		});
		expect(counted()).toEqual([
			"relay.task.started:CHAT",
			"relay.task.proven:CHAT",
			"relay.task.stopped:UNKNOWN",
			"relay.task.stopped:RELAY",
		]);
		const values = pendingCounts({ agentDir: scratch.agentDir }).map((count) => count.value);
		expect(values).toEqual([undefined, 1, 1, 1]);
	});

	it("count a level that rises later, once, and nothing for a read that stays where it was", async () => {
		await saveProofLevel(scratch.dir, levelRecord("t1", "L1"));
		await saveProofLevel(scratch.dir, levelRecord("t1", "L2"));
		await saveProofLevel(scratch.dir, levelRecord("t1", "L2"));
		await saveProofLevel(scratch.dir, levelRecord("t1", "L3"));
		expect(counted()).toEqual(["relay.task.level", "relay.task.level"]);
		expect(pendingCounts({ agentDir: scratch.agentDir }).map((count) => count.value)).toEqual([2, 3]);
	});
});
