/**
 * GitHub tasks (D-102): an issue relayevals.com's GitHub App hands this machine, worked here, answered with a pull
 * request. A fake fleet message carries the issue, a real queue in a scratch folder takes it, and GitHub, the site's
 * token and the publisher are fakes. Nothing reaches the network or this machine's config.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PullRequestMovedError, QueueStore, type SuggestedTask, type Task } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.js";
import {
	applyFleetCommand,
	CONTROL_OFF_MESSAGE,
	type FleetCommandDeps,
	openQueueScope,
} from "../src/core/fleet/actions.js";
import { refusedExtensions, withoutExtensions } from "../src/core/fleet/extensions.js";
import { runRemoteLoop } from "../src/core/fleet/remote.js";
import { writeRemoteSettings } from "../src/core/fleet/remote-files.js";
import {
	buildFleetSnapshot,
	type FleetCommand,
	type FleetSnapshot,
	type FleetSnapshotServices,
	sanitizeLine,
} from "../src/core/fleet/snapshot.js";
import {
	applyGitHubIssueCommand,
	applyGitHubPullRequestCommand,
	applyGitHubStopCommand,
	readGitHubIssueArgs,
	readGitHubPullRequestArgs,
	STOPPED_FROM_SITE,
} from "../src/core/meta/github/command.js";
import {
	changeGitHubTasks,
	githubTasksPath,
	KEEP_FINISHED_MS,
	readGitHubTasks,
} from "../src/core/meta/github/records.js";
import { GitHubTaskRefused, siteTokens } from "../src/core/meta/github/site.js";
import { fleetGitHubTask } from "../src/core/meta/github/snapshot.js";
import { GITHUB_TASKS_DEFAULT, GITHUB_TASKS_OFF_MESSAGE, githubTasksEnabled } from "../src/core/meta/github/switch.js";
import {
	advanceGitHubTasks,
	CANCELLED_FROM_SITE,
	defaultGitHubWork,
	followUpRequest,
	type GitHubWork,
	MAX_RESTARTS,
	MAX_TRIES,
	publishContextFor,
	RESTART_RUN_MS,
} from "../src/core/meta/github/worker.js";
import { clearProof, saveProof } from "../src/core/meta/verify/index.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { AuditLog, panelAuditFile } from "../src/panel/audit.js";
import { HttpError } from "../src/panel/http.js";
import { PanelState } from "../src/panel/state.js";
import { cacheRelayPlan } from "./utilities.js";

const ON = { RELAY_GITHUB_TASKS: "1" };
const REF = `gt_${"a".repeat(24)}`;
const OTHER_REF = `gt_${"b".repeat(24)}`;
const KEY = "octo/app";
const ISSUE_ARGS = { ref: REF, repo: "octo/app", issue: 12, by: "maintainer" };

let commandCount = 0;
function issueCommand(args: Record<string, unknown> = ISSUE_ARGS, fields: Partial<FleetCommand> = {}): FleetCommand {
	commandCount++;
	return {
		id: `fc_${commandCount.toString(16).padStart(24, "0")}`,
		createdAt: Date.now(),
		createdBy: "maintainer",
		action: "github.issue",
		args,
		...fields,
	};
}

interface Scratch {
	root: string;
	agentDir: string;
	home: string;
	repo: string;
	dir: string;
	store: QueueStore;
}

async function scratchQueue(): Promise<Scratch> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-gh-")));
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

/** GitHub, relayevals.com's token and the queue's runs played by fakes; the queue itself is real. */
function fakeWork(scratch: Scratch, overrides: Partial<GitHubWork> = {}) {
	const calls = {
		tokens: [] as string[],
		cloned: [] as Array<{ repo: string; token: string }>,
		runs: 0,
		published: [] as Array<{ id: string; token: string; repo: string }>,
		fetched: [] as Array<{ repoPath: string; branch: string; token: string }>,
		cancelled: [] as Array<{ id: string; note: string }>,
	};
	const issue: SuggestedTask = {
		title: "The export button does nothing",
		brief: "The export button does nothing\n\nSteps: click export.\n\nFrom https://github.com/octo/app/issues/12",
		source: { kind: "issue", repo: "octo/app", number: 12, url: "https://github.com/octo/app/issues/12" },
	};
	const work: GitHubWork = {
		token: async (ref) => {
			calls.tokens.push(ref);
			return { token: `ghs_fake_${calls.tokens.length}`, expiresAt: Date.now() + 3_600_000 };
		},
		repository: async (repo, token) => {
			calls.cloned.push({ repo, token });
			return scratch.repo;
		},
		queue: async () => openQueueScope(new PanelState(scratch.home), scratch.agentDir, KEY),
		issue: async () => issue,
		add: async (scope, task) => (await scope.store.addTask(task)).task,
		run: async () => {
			calls.runs++;
		},
		running: async () => false,
		publish: async (_scope, task, token, repo) => {
			calls.published.push({ id: task.id, token, repo });
			return { number: 31, url: "https://github.com/octo/app/pull/31" };
		},
		pullRequest: async (record) => ({
			number: record.issue,
			title: "The export button does nothing",
			url: `https://github.com/octo/app/pull/${record.issue}`,
			state: "open",
			merged: false,
			headRef: "relay/the-export-button-does-nothing",
			headSha: "c".repeat(40),
			sameRepository: true,
		}),
		fetchBranch: async (repoPath, branch, token) => {
			calls.fetched.push({ repoPath, branch, token });
		},
		followUp: async (_record, pull) =>
			followUpRequest(pull, { kind: "comment", author: "maintainer", body: "@relay keep the header row too" }),
		cancel: async (scope, task, note) => {
			calls.cancelled.push({ id: task.id, note });
			await scope.store.cancelTask(task.id, note);
		},
		comment: async () => ({ author: "maintainer", body: "@relay R2 should be a 429, not a 503" }),
		pause: async () => {},
		...overrides,
	};
	return { work, calls };
}

function commandDeps(scratch: Scratch, fields: Partial<FleetCommandDeps> = {}): FleetCommandDeps {
	return {
		agentDir: scratch.agentDir,
		state: new PanelState(scratch.home),
		settingsManager: SettingsManager.inMemory(),
		audit: new AuditLog(panelAuditFile(scratch.agentDir)),
		controlEnabled: true,
		receivedAt: Date.now(),
		github: { agentDir: scratch.agentDir, env: ON },
		...fields,
	};
}

async function record(scratch: Scratch) {
	const [found] = await readGitHubTasks(scratch.agentDir);
	if (!found) throw new Error("no GitHub task recorded");
	return found;
}

const advance = (scratch: Scratch, work: GitHubWork, now?: () => number) =>
	advanceGitHubTasks({ agentDir: scratch.agentDir, work, wait: true, ...(now ? { now } : {}) });

describe("the switch", () => {
	it("is off unless RELAY_GITHUB_TASKS says on, with the same yes and no words as the others", () => {
		expect(GITHUB_TASKS_DEFAULT).toBe(false);
		expect(githubTasksEnabled({})).toBe(false);
		for (const value of ["1", "true", "yes", "on", " ON "])
			expect(githubTasksEnabled({ RELAY_GITHUB_TASKS: value })).toBe(true);
		for (const value of ["0", "false", "no", "off", "maybe"]) {
			expect(githubTasksEnabled({ RELAY_GITHUB_TASKS: value })).toBe(false);
		}
	});
});

describe("a github.issue command", () => {
	let scratch: Scratch;
	beforeEach(async () => {
		scratch = await scratchQueue();
	});
	afterEach(() => rmSync(scratch.root, { recursive: true, force: true }));

	it("records the issue, once per ref, and writes its line in the audit log", async () => {
		const first = await applyFleetCommand(issueCommand(), commandDeps(scratch));
		expect(first).toEqual({
			status: "applied",
			message: "Took issue #12; Relay works it here and opens a pull request.",
		});
		expect(await record(scratch)).toMatchObject({ ...ISSUE_ARGS, state: "accepted" });
		const again = await applyFleetCommand(issueCommand(), commandDeps(scratch));
		expect(again).toEqual({ status: "applied", message: "Already working issue #12." });
		expect(await readGitHubTasks(scratch.agentDir)).toHaveLength(1);
		const audit = await new AuditLog(panelAuditFile(scratch.agentDir)).read();
		expect(audit.entries.map((entry) => [entry.action, entry.target])).toEqual([
			["remote.github.issue", "octo/app#12"],
			["remote.github.issue", "octo/app#12"],
		]);
		// The message never names the repository: owner/name reads as a path to the site, which hides it.
		expect(first.message).not.toContain("octo/app");
	});

	it("with the switch off, is refused in one sentence and writes nothing", async () => {
		const result = await applyFleetCommand(
			issueCommand(),
			commandDeps(scratch, { github: { agentDir: scratch.agentDir, env: {} } }),
		);
		expect(result).toEqual({ status: "refused", message: GITHUB_TASKS_OFF_MESSAGE });
		expect(() => readFileSync(githubTasksPath(scratch.agentDir))).toThrow();
	});

	it("needs control on, and a caller that offers GitHub tasks", async () => {
		expect(await applyFleetCommand(issueCommand(), commandDeps(scratch, { controlEnabled: false }))).toEqual({
			status: "refused",
			message: CONTROL_OFF_MESSAGE,
		});
		const { github: _github, ...without } = commandDeps(scratch);
		expect((await applyFleetCommand(issueCommand(), without)).message).toContain("cannot take GitHub tasks");
		expect(await readGitHubTasks(scratch.agentDir)).toEqual([]);
	});

	it("takes ids only, each of the shape relayevals.com sends", async () => {
		expect(readGitHubIssueArgs({ ...ISSUE_ARGS, comment: 9001 })).toEqual({ ...ISSUE_ARGS, comment: 9001 });
		expect(readGitHubIssueArgs({ ...ISSUE_ARGS, title: "Fix it" })).toBe("A GitHub task carries only ids.");
		expect(readGitHubIssueArgs({ ...ISSUE_ARGS, ref: "t0001" })).toContain("no ref");
		expect(readGitHubIssueArgs({ ...ISSUE_ARGS, repo: "../../etc" })).toContain("no repository");
		expect(readGitHubIssueArgs({ ...ISSUE_ARGS, repo: "-oProxyCommand=x/y" })).toContain("no repository");
		expect(readGitHubIssueArgs({ ...ISSUE_ARGS, issue: 0 })).toContain("no issue");
		expect(readGitHubIssueArgs({ ...ISSUE_ARGS, comment: -1 })).toContain("comment");
		expect(readGitHubIssueArgs({ ...ISSUE_ARGS, by: "two words" })).toContain("who asked");
		const refused = await applyGitHubIssueCommand(
			{ ...ISSUE_ARGS, issue: "12" },
			{ agentDir: scratch.agentDir, env: ON },
		);
		expect(refused).toEqual({ status: "refused", message: "The GitHub task names no issue." });
	});
});

describe("working a GitHub task", () => {
	let scratch: Scratch;
	beforeEach(async () => {
		scratch = await scratchQueue();
		await applyGitHubIssueCommand(ISSUE_ARGS, { agentDir: scratch.agentDir, env: ON });
	});
	afterEach(() => rmSync(scratch.root, { recursive: true, force: true }));

	it("queues the issue with the App's token and starts a run, as the issue's own task", async () => {
		const { work, calls } = fakeWork(scratch);
		await advance(scratch, work);
		const task = (await scratch.store.read()).tasks[0];
		expect(task).toMatchObject({
			title: "The export button does nothing",
			source: { kind: "issue", repo: "octo/app", number: 12 },
			status: "queued",
		});
		expect(await record(scratch)).toMatchObject({
			state: "queued",
			queueKey: KEY,
			taskId: task?.id,
			repoPath: scratch.repo,
		});
		expect(calls.tokens).toEqual([REF]);
		expect(calls.cloned).toEqual([{ repo: "octo/app", token: "ghs_fake_1" }]);
		expect(calls.runs).toBe(1);
	});

	it("sends a set-aside task for the same issue back for one more attempt rather than adding it twice", async () => {
		const { task } = await scratch.store.addTask({
			title: "The export button does nothing",
			brief: "x",
			source: { kind: "issue", repo: "octo/app", number: 12, url: "https://github.com/octo/app/issues/12" },
		});
		await scratch.store.update(task.id, (current) => {
			current.status = "parked";
			current.parkedReason = "The checks failed.";
		});
		const { work } = fakeWork(scratch);
		await advance(scratch, work);
		const tasks = (await scratch.store.read()).tasks;
		expect(tasks).toHaveLength(1);
		expect(tasks[0]?.status).toBe("queued");
		expect(await record(scratch)).toMatchObject({ state: "queued", taskId: task.id });
	});

	it("stops at once when relayevals.com no longer has the task for this machine, or the plan refuses", async () => {
		const refused = fakeWork(scratch, {
			token: async () => {
				throw new GitHubTaskRefused("relayevals.com no longer has this task for this machine.");
			},
		});
		await advance(scratch, refused.work);
		expect(await record(scratch)).toMatchObject({
			state: "stopped",
			reason: "relayevals.com no longer has this task for this machine.",
		});

		await applyGitHubIssueCommand({ ...ISSUE_ARGS, ref: OTHER_REF }, { agentDir: scratch.agentDir, env: ON });
		const plan = fakeWork(scratch, {
			run: async () => {
				throw new HttpError(402, "Unattended runs are a Pro feature.");
			},
		});
		await advance(scratch, plan.work);
		const tasks = await readGitHubTasks(scratch.agentDir);
		expect(tasks.find((task) => task.ref === OTHER_REF)).toMatchObject({
			state: "stopped",
			reason: "Unattended runs are a Pro feature.",
		});
	});

	it("tries again what may pass, and stops after five tries", async () => {
		const flaky = fakeWork(scratch, {
			token: async () => {
				throw new Error("relayevals.com could not be reached: fetch failed");
			},
		});
		for (let turn = 1; turn < MAX_TRIES; turn++) {
			await advance(scratch, flaky.work);
			expect(await record(scratch)).toMatchObject({ state: "accepted", tries: turn });
		}
		await advance(scratch, flaky.work);
		expect(await record(scratch)).toMatchObject({
			state: "stopped",
			reason: "Getting it ready failed 5 times: relayevals.com could not be reached: fetch failed",
		});
	});

	describe("once it is queued", () => {
		let task: Task;
		beforeEach(async () => {
			await advance(scratch, fakeWork(scratch).work);
			const queued = (await scratch.store.read()).tasks[0];
			if (!queued) throw new Error("not queued");
			task = queued;
		});

		it("is opened when the run opened its pull request", async () => {
			await scratch.store.update(task.id, (current) => {
				current.status = "verified";
				current.commit = "a".repeat(40);
				current.pullRequest = { number: 7, url: "https://github.com/octo/app/pull/7" };
			});
			const { work, calls } = fakeWork(scratch);
			await advance(scratch, work);
			expect(await record(scratch)).toMatchObject({
				state: "opened",
				pullRequest: "https://github.com/octo/app/pull/7",
			});
			expect(calls.published).toEqual([]);
		});

		it("publishes a verified task the run could not, with the App's token and the existing publisher", async () => {
			await scratch.store.update(task.id, (current) => {
				current.status = "verified";
				current.commit = "a".repeat(40);
				current.publishError = "no GitHub token on this machine";
			});
			const { work, calls } = fakeWork(scratch);
			await advance(scratch, work);
			expect(calls.published).toEqual([{ id: task.id, token: "ghs_fake_1", repo: "octo/app" }]);
			expect(await record(scratch)).toMatchObject({
				state: "opened",
				pullRequest: "https://github.com/octo/app/pull/31",
			});
			const saved = (await scratch.store.read()).tasks[0];
			expect(saved?.pullRequest).toEqual({ number: 31, url: "https://github.com/octo/app/pull/31" });
			expect(saved?.publishError).toBeUndefined();
		});

		it("stops, in the queue's own words, when the task is set aside, taken off, or changed nothing", async () => {
			await scratch.store.update(task.id, (current) => {
				current.status = "parked";
				current.parkedReason = "npm test failed on the base branch.";
			});
			await advance(scratch, fakeWork(scratch).work);
			expect(await record(scratch)).toMatchObject({
				state: "stopped",
				reason: "npm test failed on the base branch.",
			});
		});

		it("stops when the run verified it without a change", async () => {
			await scratch.store.update(task.id, (current) => {
				current.status = "verified";
			});
			await advance(scratch, fakeWork(scratch).work);
			expect(await record(scratch)).toMatchObject({
				state: "stopped",
				reason: "Relay finished without changing anything, so there is no pull request.",
			});
		});

		it("starts the run again when it ended while the task waits, but not every sync", async () => {
			const { work, calls } = fakeWork(scratch);
			await advance(scratch, work);
			expect(calls.runs).toBe(0);
			await advance(scratch, work, () => Date.now() + RESTART_RUN_MS + 1);
			expect(calls.runs).toBe(1);
			const busy = fakeWork(scratch, { running: async () => true });
			await advance(scratch, busy.work, () => Date.now() + 2 * RESTART_RUN_MS);
			expect(busy.calls.runs).toBe(0);
		});

		it("stops, with the run's own last words, when runs keep ending without the task", async () => {
			const { work, calls } = fakeWork(scratch, {
				lastRunLine: async () => "The blueprint has no test, lint or build command verified on this machine yet.",
			});
			let at = Date.now();
			for (let restart = 1; restart <= MAX_RESTARTS; restart++) {
				at += RESTART_RUN_MS + 1;
				await advance(scratch, work, () => at);
				expect(await record(scratch)).toMatchObject({ state: "queued", restarts: restart });
			}
			at += RESTART_RUN_MS + 1;
			await advance(scratch, work, () => at);
			expect(calls.runs).toBe(MAX_RESTARTS);
			expect(await record(scratch)).toMatchObject({
				state: "stopped",
				reason: `Relay started a run on the repository's queue ${MAX_RESTARTS + 1} times and none worked the task. The last run said: The blueprint has no test, lint or build command verified on this machine yet.`,
			});
		});
	});
});

describe("the github block", () => {
	let scratch: Scratch;
	beforeEach(async () => {
		scratch = await scratchQueue();
	});
	afterEach(() => rmSync(scratch.root, { recursive: true, force: true }));

	function services(env: NodeJS.ProcessEnv): FleetSnapshotServices {
		const authStorage = AuthStorage.inMemory();
		return {
			authStorage,
			modelRegistry: ModelRegistry.inMemory(authStorage),
			settingsManager: SettingsManager.inMemory(),
			accountPath: relayAccountPath(scratch.agentDir),
			env,
			github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
			discoverDaemons: async () => [],
			state: new PanelState(scratch.home),
		};
	}

	const snapshot = (env: NodeJS.ProcessEnv) =>
		buildFleetSnapshot({
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(env),
			acks: [],
			machine: { controlEnabled: true },
		});

	it("is sent only with the switch on, and says ids, states, links and Relay's words only", async () => {
		const now = Date.now();
		await changeGitHubTasks(scratch.agentDir, (records) => {
			records.push(
				{
					...ISSUE_ARGS,
					state: "queued",
					receivedAt: now - 3,
					updatedAt: now,
					repoPath: scratch.repo,
					taskId: "t0001",
				},
				{
					...ISSUE_ARGS,
					ref: OTHER_REF,
					issue: 13,
					state: "stopped",
					receivedAt: now - 2,
					updatedAt: now,
					reason: `npm test failed in ${scratch.repo}/src/a.test.ts with token=abc123`,
				},
				{
					...ISSUE_ARGS,
					ref: `gt_${"c".repeat(24)}`,
					issue: 14,
					state: "opened",
					receivedAt: now - 1,
					updatedAt: now,
					pullRequest: "https://github.com/octo/app/pull/31",
				},
			);
		});
		expect((await snapshot({})).github).toBeUndefined();
		const block = (await snapshot(ON)).github;
		expect(block).toEqual({
			tasks: [
				{ ref: `gt_${"c".repeat(24)}`, state: "opened", pullRequest: "https://github.com/octo/app/pull/31" },
				{ ref: OTHER_REF, state: "stopped", reason: "npm test failed in … with token=…" },
				{ ref: REF, state: "working" },
			],
		});
		expect(JSON.stringify(block)).not.toContain(scratch.root);
	});

	it("never sends a link that is not a pull request's, and an empty block when nothing was handed over", async () => {
		expect(
			fleetGitHubTask(
				{ ...ISSUE_ARGS, state: "opened", receivedAt: 0, updatedAt: 0, pullRequest: "javascript:alert(1)" },
				sanitizeLine,
			),
		).toEqual({ ref: REF, state: "stopped", reason: "Relay stopped." });
		expect((await snapshot(ON)).github).toEqual({ tasks: [] });
	});

	it("is an extension: left out for a site that does not take it yet", async () => {
		expect(refusedExtensions(["github.tasks[0].state"])).toEqual(["github"]);
		const full = (await snapshot(ON)) as FleetSnapshot;
		expect(withoutExtensions(full, ["github"]).github).toBeUndefined();
		expect(full.github).toBeDefined();
	});

	it("keeps a finished task a week, then drops it", async () => {
		const now = Date.now();
		await changeGitHubTasks(
			scratch.agentDir,
			(records) => {
				records.push(
					{
						...ISSUE_ARGS,
						state: "opened",
						receivedAt: now,
						updatedAt: now - KEEP_FINISHED_MS - 1,
						pullRequest: "https://github.com/octo/app/pull/1",
					},
					{
						...ISSUE_ARGS,
						ref: OTHER_REF,
						state: "queued",
						receivedAt: now,
						updatedAt: now - KEEP_FINISHED_MS - 1,
					},
				);
			},
			now,
		);
		expect((await readGitHubTasks(scratch.agentDir)).map((task) => task.ref)).toEqual([OTHER_REF]);
	});
});

describe("relayevals.com's token", () => {
	it("is asked with the machine's sign-in and the task's ref, and held while it is good", async () => {
		const seen: Array<{ url: string; authorization: string; body: string }> = [];
		const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			seen.push({
				url: String(url),
				authorization: String((init?.headers as Record<string, string>).authorization),
				body: String(init?.body),
			});
			return new Response(JSON.stringify({ token: "ghs_x", expiresAt: Date.now() + 3_600_000, repo: "octo/app" }), {
				status: 200,
			});
		});
		const tokens = siteTokens({ server: "https://relay.test/", token: "tok-1" }, { fetch });
		expect(await tokens(REF)).toMatchObject({ token: "ghs_x" });
		expect(await tokens(REF)).toMatchObject({ token: "ghs_x" });
		expect(seen).toEqual([
			{
				url: "https://relay.test/api/github-app/token",
				authorization: "Bearer tok-1",
				body: JSON.stringify({ ref: REF }),
			},
		]);
	});

	it("is refused for a task that is not this machine's any more, and fails softly when the site is away", async () => {
		const answer = (status: number) =>
			siteTokens(
				{ server: "https://relay.test", token: "t" },
				{
					fetch: async () => new Response("{}", { status }),
				},
			);
		await expect(answer(404)(REF)).rejects.toBeInstanceOf(GitHubTaskRefused);
		await expect(answer(401)(REF)).rejects.toBeInstanceOf(GitHubTaskRefused);
		const busy = answer(503)(REF);
		await expect(busy).rejects.toThrow("relayevals.com answered 503");
		await expect(busy).rejects.not.toBeInstanceOf(GitHubTaskRefused);
		const away = siteTokens(
			{ server: "https://relay.test", token: "t" },
			{
				fetch: async () => {
					throw new Error("fetch failed");
				},
			},
		);
		await expect(away(REF)).rejects.toThrow("relayevals.com could not be reached: fetch failed");
	});
});

describe("the real work's queue steps", () => {
	let scratch: Scratch;
	beforeEach(async () => {
		scratch = await scratchQueue();
		cacheRelayPlan(scratch.agentDir, "pro");
	});
	afterEach(() => rmSync(scratch.root, { recursive: true, force: true }));

	it("finds the repository among this machine's queues, adds past the plan's gate, and starts an unattended run", async () => {
		const starts: Array<{ repoPath: string; queueDir: string }> = [];
		const work = defaultGitHubWork({
			agentDir: scratch.agentDir,
			home: scratch.home,
			account: { server: "https://relay.test", token: "t" },
			startRun: async (input) => {
				starts.push({ repoPath: input.repoPath, queueDir: input.queueDir });
				return { pid: 4242, logFile: join(input.queueDir, "runs", "unattended.log") };
			},
		});
		expect(await work.repository("Octo/App", "ghs_unused")).toBe(scratch.repo);
		const scope = await openQueueScope(new PanelState(scratch.home), scratch.agentDir, KEY);
		const task = await work.add(scope, {
			title: "Fix it",
			brief: "Fix it",
			source: { kind: "issue", repo: "octo/app", number: 12, url: "https://github.com/octo/app/issues/12" },
		});
		expect(task.source).toMatchObject({ kind: "issue", number: 12 });
		await work.run(scope);
		expect(starts).toEqual([{ repoPath: scratch.repo, queueDir: scratch.dir }]);
		expect(await work.running(scope)).toBe(false);
	});

	it("opens a verified task's pull request with its report and the verifier's proof of the attempt that was verified", async () => {
		const scope = await openQueueScope(new PanelState(scratch.home), scratch.agentDir, KEY);
		const reportPath = join(scratch.root, "report.md");
		writeFileSync(reportPath, "# Fix the export button\n\nWhat was done.\n");
		const { task } = await scratch.store.addTask({ title: "Fix it", brief: "Fix it" });
		const verified: Task = { ...task, status: "verified", attempts: 2, reportPath, commit: "a".repeat(40) };

		// Nothing kept: the report alone, as before.
		expect(await publishContextFor(scope, verified)).toEqual({
			gates: [],
			baseBranch: "origin/main",
			changedFiles: [],
			report: "# Fix the export button\n\nWhat was done.\n",
		});
		// The meta run kept the proof of attempt 2, the one that was verified: the pull request carries it after the report.
		await saveProof(scope.dir, task.id, 2, "## Proof\n\na2 (Claude Code) is picked.\n");
		expect((await publishContextFor(scope, verified)).proof).toBe("## Proof\n\na2 (Claude Code) is picked.\n");
		// A proof of another attempt is not this one's.
		expect((await publishContextFor(scope, { ...verified, attempts: 3 })).proof).toBeUndefined();
		await clearProof(scope.dir, task.id);
		expect((await publishContextFor(scope, verified)).proof).toBeUndefined();
	});

	it("reads the issue and the comment that asked from GitHub, with the App's token", async () => {
		const requests: Array<{ path: string; authorization: string }> = [];
		vi.stubGlobal("fetch", async (url: string | URL | Request, init?: RequestInit) => {
			const path = new URL(String(url)).pathname;
			requests.push({ path, authorization: String((init?.headers as Record<string, string>).Authorization) });
			const body = path.endsWith("/comments/9001")
				? { body: "@relay please fix, and keep the old file format", user: { login: "maintainer" } }
				: {
						number: 12,
						title: "The export button does nothing",
						body: "Steps: click export.",
						html_url: "https://github.com/octo/app/issues/12",
						labels: [{ name: "priority:high" }],
					};
			return new Response(JSON.stringify(body), { status: 200 });
		});
		try {
			const work = defaultGitHubWork({
				agentDir: scratch.agentDir,
				home: scratch.home,
				account: { server: "x", token: "t" },
			});
			const task = await work.issue(
				{ ...ISSUE_ARGS, comment: 9001, state: "accepted", receivedAt: 0, updatedAt: 0 },
				"ghs_app",
			);
			expect(task).toEqual({
				title: "The export button does nothing",
				brief: "The export button does nothing\n\nSteps: click export.\n\nFrom https://github.com/octo/app/issues/12\n\nAsked on the issue by @maintainer:\n\n@relay please fix, and keep the old file format",
				source: { kind: "issue", repo: "octo/app", number: 12, url: "https://github.com/octo/app/issues/12" },
				priority: "high",
			});
			expect(requests).toEqual([
				{ path: "/repos/octo/app/issues/12", authorization: "Bearer ghs_app" },
				{ path: "/repos/octo/app/issues/comments/9001", authorization: "Bearer ghs_app" },
			]);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

interface Recorded {
	method: string;
	url: string;
	body: unknown;
}

async function fakeRelay(answer: (request: Recorded, index: number) => { status: number; body?: unknown }) {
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
			const reply = answer(
				recorded,
				requests.filter((r) => r.method === "POST" && r.url === "/api/fleet/sync").length - 1,
			);
			response.writeHead(reply.status, { "content-type": "application/json" });
			response.end(reply.body === undefined ? "" : JSON.stringify(reply.body));
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests };
}

describe("through the sync loop", () => {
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

	it("takes the issue from a sync's reply, works it, and reports its pull request in the next snapshots", async () => {
		const handed = issueCommand();
		relay = await fakeRelay((request, index) =>
			request.url === "/api/fleet/sync" && index === 0
				? { status: 200, body: { commands: [handed], nextSyncSeconds: 30 } }
				: { status: 200, body: { commands: [], nextSyncSeconds: 30 } },
		);
		saveRelayAccount(
			{
				server: relay.origin,
				producerId: "p1",
				token: "tok-1",
				githubLogin: "octo",
				linkedAt: "2026-10-24T00:00:00Z",
			},
			relayAccountPath(scratch.agentDir),
		);
		const { work, calls } = fakeWork(scratch, {
			// The run verifies the task and opens its pull request, as a queue run would.
			run: async (scope) => {
				const queued = (await scope.store.read()).tasks[0];
				if (queued) {
					await scope.store.update(queued.id, (task) => {
						task.status = "verified";
						task.commit = "b".repeat(40);
						task.pullRequest = { number: 44, url: "https://github.com/octo/app/pull/44" };
					});
				}
			},
		});
		const authStorage = AuthStorage.inMemory();
		const controller = new AbortController();
		let syncs = 0;
		await runRemoteLoop({
			signal: controller.signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: {
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				settingsManager: SettingsManager.inMemory(),
				accountPath: relayAccountPath(scratch.agentDir),
				env: ON,
				github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
				discoverDaemons: async () => [],
				state: new PanelState(scratch.home),
			},
			nudges: false,
			github: { work, wait: true },
			sleep: async () => {
				syncs++;
				if (syncs >= 3) controller.abort();
			},
		});
		const snapshots = relay.requests
			.filter((request) => request.url === "/api/fleet/sync")
			.map((request) => request.body as FleetSnapshot);
		expect(snapshots.length).toBeGreaterThanOrEqual(3);
		// The first sync says this machine takes GitHub tasks, and has none yet.
		expect(snapshots[0]?.github).toEqual({ tasks: [] });
		// The next carries the command's answer and the task, accepted.
		expect(snapshots[1]?.acks.map((ack) => [ack.id, ack.status])).toEqual([[handed.id, "applied"]]);
		// Then it is queued and its run opened the pull request, which the snapshot reports.
		expect(snapshots.at(-1)?.github).toEqual({
			tasks: [{ ref: REF, state: "opened", pullRequest: "https://github.com/octo/app/pull/44" }],
		});
		expect(calls.tokens).toEqual([REF]);
		// The queue's task title goes as every title does (D-57); the issue's text never does.
		expect(JSON.stringify(snapshots)).not.toContain("Steps: click export.");
	});

	it("with the switch off, sends no block and refuses the command", async () => {
		const handed = issueCommand();
		relay = await fakeRelay((request, index) =>
			request.url === "/api/fleet/sync" && index === 0
				? { status: 200, body: { commands: [handed], nextSyncSeconds: 30 } }
				: { status: 200, body: { commands: [], nextSyncSeconds: 30 } },
		);
		saveRelayAccount(
			{
				server: relay.origin,
				producerId: "p1",
				token: "tok-1",
				githubLogin: "octo",
				linkedAt: "2026-10-24T00:00:00Z",
			},
			relayAccountPath(scratch.agentDir),
		);
		const { work, calls } = fakeWork(scratch);
		const authStorage = AuthStorage.inMemory();
		const controller = new AbortController();
		let syncs = 0;
		await runRemoteLoop({
			signal: controller.signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: {
				authStorage,
				modelRegistry: ModelRegistry.inMemory(authStorage),
				settingsManager: SettingsManager.inMemory(),
				accountPath: relayAccountPath(scratch.agentDir),
				env: {},
				github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
				discoverDaemons: async () => [],
				state: new PanelState(scratch.home),
			},
			nudges: false,
			github: { work, wait: true },
			sleep: async () => {
				syncs++;
				if (syncs >= 2) controller.abort();
			},
		});
		const snapshots = relay.requests
			.filter((request) => request.url === "/api/fleet/sync")
			.map((request) => request.body as FleetSnapshot);
		expect(snapshots.every((snapshot) => snapshot.github === undefined)).toBe(true);
		expect(snapshots[1]?.acks).toEqual([
			expect.objectContaining({ id: handed.id, status: "refused", message: GITHUB_TASKS_OFF_MESSAGE }),
		]);
		expect(calls.tokens).toEqual([]);
		expect(() => readFileSync(githubTasksPath(scratch.agentDir))).toThrow();
		writeFileSync(join(scratch.root, "done"), "");
	});
});

/* ──────────────────────────────────────────────────────────────────────────
   ROUND TWO (D-102, amended 25 Oct 2026): a follow-up on a pull request Relay
   opened, and a task relayevals.com tells this machine to stop.
   ────────────────────────────────────────────────────────────────────────── */

const FOLLOW_UP_REF = `gt_${"f".repeat(24)}`;
const FOLLOW_UP_ARGS = { ref: FOLLOW_UP_REF, repo: "octo/app", pullRequest: 31, comment: 9101, by: "maintainer" };

function command(action: FleetCommand["action"], args: Record<string, unknown>): FleetCommand {
	return issueCommand(args, { action });
}

describe("a github.pull_request command", () => {
	let scratch: Scratch;
	beforeEach(async () => {
		scratch = await scratchQueue();
	});
	afterEach(() => rmSync(scratch.root, { recursive: true, force: true }));

	it("records the follow-up on the pull request, once per ref, with its line in the audit log", async () => {
		const first = await applyFleetCommand(command("github.pull_request", FOLLOW_UP_ARGS), commandDeps(scratch));
		expect(first).toEqual({
			status: "applied",
			message: "Took pull request #31; Relay works the follow-up here and pushes it to the pull request.",
		});
		expect(await record(scratch)).toMatchObject({
			ref: FOLLOW_UP_REF,
			repo: "octo/app",
			issue: 31,
			comment: 9101,
			followUp: true,
			state: "accepted",
		});
		expect(
			(await applyFleetCommand(command("github.pull_request", FOLLOW_UP_ARGS), commandDeps(scratch))).message,
		).toBe("Already working pull request #31.");
		const audit = await new AuditLog(panelAuditFile(scratch.agentDir)).read();
		expect(audit.entries.map((entry) => [entry.action, entry.target])).toEqual([
			["remote.github.pull_request", "octo/app#31"],
			["remote.github.pull_request", "octo/app#31"],
		]);
	});

	it("takes ids only, a review's as well as a comment's, and is refused with the switch off", async () => {
		expect(readGitHubPullRequestArgs({ ...FOLLOW_UP_ARGS, comment: undefined, review: 5501 })).toEqual({
			ref: FOLLOW_UP_REF,
			repo: "octo/app",
			pullRequest: 31,
			review: 5501,
			by: "maintainer",
		});
		expect(readGitHubPullRequestArgs({ ...FOLLOW_UP_ARGS, body: "keep the header" })).toBe(
			"A GitHub task carries only ids.",
		);
		expect(readGitHubPullRequestArgs({ ...FOLLOW_UP_ARGS, pullRequest: 0 })).toContain("no pull request");
		expect(readGitHubPullRequestArgs({ ...FOLLOW_UP_ARGS, review: -2 })).toContain("review");
		expect(await applyGitHubPullRequestCommand(FOLLOW_UP_ARGS, { agentDir: scratch.agentDir, env: {} })).toEqual({
			status: "refused",
			message: GITHUB_TASKS_OFF_MESSAGE,
		});
		expect(await readGitHubTasks(scratch.agentDir)).toEqual([]);
	});
});

describe("a github.stop command", () => {
	let scratch: Scratch;
	beforeEach(async () => {
		scratch = await scratchQueue();
		await applyGitHubIssueCommand(ISSUE_ARGS, { agentDir: scratch.agentDir, env: ON });
	});
	afterEach(() => rmSync(scratch.root, { recursive: true, force: true }));

	it("stops the task here at once, to be cancelled in the queue, and says so in its audit line", async () => {
		const stopped = await applyFleetCommand(command("github.stop", { ref: REF }), commandDeps(scratch));
		expect(stopped).toEqual({
			status: "applied",
			message: "Stopped issue #12: relayevals.com gave it to another machine.",
		});
		expect(await record(scratch)).toMatchObject({ state: "stopped", reason: STOPPED_FROM_SITE, cancel: true });
		const audit = await new AuditLog(panelAuditFile(scratch.agentDir)).read();
		expect(audit.entries.map((entry) => [entry.action, entry.target])).toEqual([["remote.github.stop", REF]]);
		// Finished already: left as it is.
		expect((await applyGitHubStopCommand({ ref: REF }, { agentDir: scratch.agentDir, env: ON })).message).toBe(
			"Issue #12 was already finished here.",
		);
		expect(await applyGitHubStopCommand({ ref: OTHER_REF }, { agentDir: scratch.agentDir, env: ON })).toEqual({
			status: "applied",
			message: "This machine has no such GitHub task.",
		});
		expect(
			(await applyGitHubStopCommand({ ref: REF, why: "x" }, { agentDir: scratch.agentDir, env: ON })).status,
		).toBe("refused");
	});

	it("leaves a task that already opened its pull request as it is", async () => {
		await changeGitHubTasks(scratch.agentDir, (records) => {
			const found = records[0];
			if (found) Object.assign(found, { state: "opened", pullRequest: "https://github.com/octo/app/pull/31" });
		});
		const before = await record(scratch);
		expect((await applyGitHubStopCommand({ ref: REF }, { agentDir: scratch.agentDir, env: ON })).message).toBe(
			"Issue #12 was already finished here.",
		);
		expect(await record(scratch)).toEqual(before);
	});

	it("takes afresh a task it had stopped, when relayevals.com hands it to this machine again", async () => {
		await applyGitHubStopCommand({ ref: REF }, { agentDir: scratch.agentDir, env: ON });
		const again = await applyFleetCommand(issueCommand(), commandDeps(scratch));
		expect(again.message).toBe("Took issue #12 again; Relay works it here and opens a pull request.");
		const fresh = await record(scratch);
		expect(fresh).toMatchObject({ state: "accepted" });
		expect(fresh.reason).toBeUndefined();
		expect(fresh.cancel).toBeUndefined();
	});
});

describe("working a follow-up on a pull request", () => {
	let scratch: Scratch;
	beforeEach(async () => {
		scratch = await scratchQueue();
		await applyGitHubPullRequestCommand(FOLLOW_UP_ARGS, { agentDir: scratch.agentDir, env: ON });
	});
	afterEach(() => rmSync(scratch.root, { recursive: true, force: true }));

	it("fetches the pull request's branch with the App's token and queues a follow-up that starts there", async () => {
		const { work, calls } = fakeWork(scratch);
		await advance(scratch, work);
		const [task] = (await scratch.store.read()).tasks;
		expect(task).toMatchObject({
			title: "Follow up on pull request #31: The export button does nothing",
			source: { kind: "text" },
			status: "queued",
			followsUp: {
				pullRequest: { number: 31, url: "https://github.com/octo/app/pull/31" },
				branch: "relay/the-export-button-does-nothing",
			},
		});
		expect(task?.brief).toContain("Asked on the pull request by @maintainer:\n\n@relay keep the header row too");
		expect(calls.fetched).toEqual([
			{ repoPath: scratch.repo, branch: "relay/the-export-button-does-nothing", token: "ghs_fake_1" },
		]);
		expect(calls.runs).toBe(1);
		expect(await record(scratch)).toMatchObject({ state: "queued", taskId: task?.id });
	});

	it("does not add a second follow-up while one for the same pull request still waits", async () => {
		const { task: waiting } = await scratch.store.addTask({
			title: "Follow up on pull request #31",
			brief: "Earlier.",
			followsUp: { pullRequest: { number: 31, url: "https://github.com/octo/app/pull/31" }, branch: "relay/x" },
		});
		await advance(scratch, fakeWork(scratch).work);
		expect((await scratch.store.read()).tasks).toHaveLength(1);
		expect(await record(scratch)).toMatchObject({ state: "queued", taskId: waiting.id });
	});

	it("stops at once on a pull request that is merged, closed, from a fork or on a branch it cannot push", async () => {
		const cases: Array<[Partial<Awaited<ReturnType<GitHubWork["pullRequest"]>>>, string]> = [
			[{ state: "closed", merged: true }, "Pull request #31 was merged, so Relay did not change it."],
			[{ state: "closed" }, "Pull request #31 is closed, so Relay did not change it."],
			[{ sameRepository: false }, "Pull request #31's branch is in another repository, so Relay cannot push to it."],
			[{ headRef: "main:refs/heads/x" }, "Pull request #31's branch has a name Relay does not push to."],
			[{ headRef: "--upload-pack=x" }, "Pull request #31's branch has a name Relay does not push to."],
		];
		for (const [pull, reason] of cases) {
			rmSync(githubTasksPath(scratch.agentDir), { force: true });
			await applyGitHubPullRequestCommand(FOLLOW_UP_ARGS, { agentDir: scratch.agentDir, env: ON });
			const base = fakeWork(scratch).work;
			const { work, calls } = fakeWork(scratch, {
				pullRequest: async (record, token) => ({ ...(await base.pullRequest(record, token)), ...pull }),
			});
			await advance(scratch, work);
			expect(await record(scratch), reason).toMatchObject({ state: "stopped", reason });
			expect(calls.fetched).toEqual([]);
		}
		expect((await scratch.store.read()).tasks).toEqual([]);
	});

	describe("once it is queued", () => {
		let task: Task;
		beforeEach(async () => {
			await advance(scratch, fakeWork(scratch).work);
			const queued = (await scratch.store.read()).tasks[0];
			if (!queued) throw new Error("not queued");
			task = queued;
		});

		it("is done when its commit reached the pull request, the run's push or the App's", async () => {
			await scratch.store.update(task.id, (current) => {
				current.status = "verified";
				current.commit = "a".repeat(40);
				current.publishError = "no GitHub token on this machine";
			});
			const { work, calls } = fakeWork(scratch);
			await advance(scratch, work);
			expect(calls.published).toEqual([{ id: task.id, token: "ghs_fake_1", repo: "octo/app" }]);
			expect(await record(scratch)).toMatchObject({
				state: "opened",
				pullRequest: "https://github.com/octo/app/pull/31",
			});
		});

		it("stops in a follow-up's words when it changed nothing, or the branch moved under it", async () => {
			await scratch.store.update(task.id, (current) => {
				current.status = "verified";
			});
			await advance(scratch, fakeWork(scratch).work);
			expect(await record(scratch)).toMatchObject({
				state: "stopped",
				reason: "Relay finished without changing anything, so it pushed nothing to the pull request.",
			});
		});

		it("stops at once, in the publisher's words, when someone pushed to the pull request meanwhile", async () => {
			await scratch.store.update(task.id, (current) => {
				current.status = "verified";
				current.commit = "a".repeat(40);
			});
			const moved = fakeWork(scratch, {
				publish: async () => {
					throw new PullRequestMovedError(
						"Pull request #31's branch moved while Relay worked, so Relay did not push over it.",
					);
				},
			});
			await advance(scratch, moved.work);
			expect(await record(scratch)).toMatchObject({
				state: "stopped",
				reason: "Pull request #31's branch moved while Relay worked, so Relay did not push over it.",
			});
		});
	});

	it("words what was asked: the comment, or the review and its comments on lines", () => {
		const pull = {
			number: 31,
			title: "The export button does nothing",
			url: "https://github.com/octo/app/pull/31",
			headRef: "relay/fix-export",
		};
		const review = followUpRequest(pull, {
			kind: "review",
			author: "maintainer",
			body: "Two things.",
			comments: [
				{ path: "src/export.ts", line: 12, body: "This drops row 0." },
				{ path: "README.md", body: "Say so here." },
			],
		});
		expect(review.title).toBe("Follow up on pull request #31: The export button does nothing");
		expect(review.brief).toBe(
			[
				"Follow up on pull request #31: The export button does nothing",
				"",
				"Pull request #31 (https://github.com/octo/app/pull/31) is one Relay opened. Its branch, relay/fix-export, is checked out here as it is on GitHub, with everything on it so far. Make the change asked below on top of it; Relay pushes your commit to the same pull request.",
				"",
				"A review by @maintainer asked for changes:",
				"",
				"Two things.",
				"",
				"On src/export.ts line 12:",
				"This drops row 0.",
				"",
				"On README.md:",
				"Say so here.",
			].join("\n"),
		);
	});
});

describe("a task relayevals.com told this machine to stop", () => {
	let scratch: Scratch;
	beforeEach(async () => {
		scratch = await scratchQueue();
		await applyGitHubIssueCommand(ISSUE_ARGS, { agentDir: scratch.agentDir, env: ON });
	});
	afterEach(() => rmSync(scratch.root, { recursive: true, force: true }));

	it("has its queued task cancelled on the next turn, and is then left alone", async () => {
		await advance(scratch, fakeWork(scratch).work);
		const [queued] = (await scratch.store.read()).tasks;
		await applyGitHubStopCommand({ ref: REF }, { agentDir: scratch.agentDir, env: ON });
		const { work, calls } = fakeWork(scratch);
		await advance(scratch, work);
		expect(calls.cancelled).toEqual([{ id: queued?.id, note: CANCELLED_FROM_SITE }]);
		expect((await scratch.store.read()).tasks[0]?.status).toBe("removed");
		const after = await record(scratch);
		expect(after).toMatchObject({ state: "stopped", reason: STOPPED_FROM_SITE });
		expect(after.cancel).toBeUndefined();
		await advance(scratch, work);
		expect(calls.cancelled).toHaveLength(1);
		expect(calls.runs).toBe(0);
	});

	it("keeps asking while a running task has no run to receive the cancel, and stops asking once it finished", async () => {
		await advance(scratch, fakeWork(scratch).work);
		const [queued] = (await scratch.store.read()).tasks;
		if (!queued) throw new Error("not queued");
		await scratch.store.update(queued.id, (current) => {
			current.status = "running";
		});
		await applyGitHubStopCommand({ ref: REF }, { agentDir: scratch.agentDir, env: ON });
		const dead = fakeWork(scratch, {
			cancel: async () => {
				throw new HttpError(409, `Task ${queued.id} stopped mid-attempt and no run is working it.`);
			},
		});
		await advance(scratch, dead.work);
		expect((await record(scratch)).cancel).toBe(true);
		await scratch.store.update(queued.id, (current) => {
			current.status = "verified";
		});
		const { work, calls } = fakeWork(scratch);
		await advance(scratch, work);
		expect(calls.cancelled).toEqual([]);
		expect((await record(scratch)).cancel).toBeUndefined();
	});

	it("is not moved on by a step that was under way when the stop came, which keeps only where the work is", async () => {
		let release: () => void = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { work } = fakeWork(scratch, {
			run: async () => {
				await held;
			},
		});
		const step = advanceGitHubTasks({ agentDir: scratch.agentDir, work, wait: true });
		// The step has added the task and is starting its run when relayevals.com says stop.
		for (let tries = 0; tries < 100 && (await scratch.store.read()).tasks.length === 0; tries++) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		await applyGitHubStopCommand({ ref: REF }, { agentDir: scratch.agentDir, env: ON });
		release();
		await step;
		const [added] = (await scratch.store.read()).tasks;
		expect(await record(scratch)).toMatchObject({ state: "stopped", cancel: true, taskId: added?.id });
		const next = fakeWork(scratch);
		await advance(scratch, next.work);
		expect(next.calls.cancelled).toEqual([{ id: added?.id, note: CANCELLED_FROM_SITE }]);
	});
});

describe("the real work's follow-up steps", () => {
	let scratch: Scratch;
	beforeEach(async () => {
		scratch = await scratchQueue();
	});
	afterEach(() => rmSync(scratch.root, { recursive: true, force: true }));

	it("reads the pull request, the review that asked and its comments on lines from GitHub, with the App's token", async () => {
		const requests: Array<{ path: string; authorization: string }> = [];
		const server = createServer((request, response) => {
			requests.push({ path: request.url ?? "", authorization: String(request.headers.authorization) });
			const bodies: Record<string, unknown> = {
				"/repos/octo/app/pulls/31": {
					number: 31,
					title: "The export button does nothing",
					html_url: "https://github.com/octo/app/pull/31",
					state: "open",
					head: { ref: "relay/fix-export", sha: "abc", repo: { full_name: "octo/app" } },
					base: { repo: { full_name: "octo/app" } },
				},
				"/repos/octo/app/pulls/31/reviews/5501": {
					body: "Keep the header row.",
					user: { login: "maintainer" },
					state: "CHANGES_REQUESTED",
				},
				"/repos/octo/app/pulls/31/reviews/5501/comments?per_page=100": [
					{ path: "src/export.ts", line: 12, body: "This drops row 0." },
				],
			};
			const body = bodies[request.url ?? ""];
			response.writeHead(body === undefined ? 404 : 200, { "content-type": "application/json" });
			response.end(JSON.stringify(body ?? {}));
		});
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		try {
			const work = defaultGitHubWork({
				agentDir: scratch.agentDir,
				home: scratch.home,
				account: { server: "x", token: "t" },
				api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			});
			const followUp = {
				ref: FOLLOW_UP_REF,
				repo: "octo/app",
				issue: 31,
				review: 5501,
				followUp: true as const,
				by: "maintainer",
				state: "accepted" as const,
				receivedAt: 0,
				updatedAt: 0,
			};
			const pull = await work.pullRequest(followUp, "ghs_app");
			expect(pull).toMatchObject({ headRef: "relay/fix-export", state: "open", sameRepository: true });
			const asked = await work.followUp(followUp, pull, "ghs_app");
			expect(asked.brief).toContain("A review by @maintainer asked for changes:\n\nKeep the header row.");
			expect(asked.brief).toContain("On src/export.ts line 12:\nThis drops row 0.");
			expect(requests.map((request) => request.authorization)).toEqual([
				"Bearer ghs_app",
				"Bearer ghs_app",
				"Bearer ghs_app",
			]);
		} finally {
			await new Promise((resolve) => server.close(resolve));
		}
	});

	it("fetches the pull request's branch into origin/<branch> for the follow-up to start from", async () => {
		const origin = join(scratch.root, "origin.git");
		const run = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
		run(scratch.root, "init", "-q", "--bare", origin);
		run(scratch.repo, "init", "-q", "-b", "main");
		run(scratch.repo, "config", "user.name", "Test");
		run(scratch.repo, "config", "user.email", "test@example.com");
		run(scratch.repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(scratch.repo, "README.md"), "base\n");
		run(scratch.repo, "add", "README.md");
		run(scratch.repo, "commit", "-q", "-m", "base");
		run(scratch.repo, "remote", "add", "origin", origin);
		run(scratch.repo, "push", "-q", "origin", "main:refs/heads/relay/fix-export");
		const work = defaultGitHubWork({
			agentDir: scratch.agentDir,
			home: scratch.home,
			account: { server: "x", token: "t" },
		});
		await work.fetchBranch(scratch.repo, "relay/fix-export", "ghs_app");
		expect(run(scratch.repo, "rev-parse", "origin/relay/fix-export")).toBe(run(scratch.repo, "rev-parse", "main"));
		// The token never lands in the clone's config.
		expect(readFileSync(join(scratch.repo, ".git", "config"), "utf8")).not.toContain("ghs_app");
	});
});
