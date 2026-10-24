/**
 * D-100: the runnable snapshot's clean machines on D-89's E2B code, against the fake E2B (`fixtures/fake-e2b.ts`)
 * whose sandboxes are local folders running their commands for real. Nothing reaches E2B or spends anything. Covered:
 * the setup, the snapshot and each check in a fresh machine from it, a setup command that fails told apart from E2B's
 * own trouble, no key, no sandbox left behind, and the whole loop from a repository's Makefile to a reused record.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { E2BCleanMachines, openE2BMachines } from "../src/core/meta/understand/machines.js";
import type { RepairRequest } from "../src/core/meta/understand/model.js";
import type { Recipe } from "../src/core/meta/understand/recipe.js";
import { RunnableSnapshots, readSnapshotRecord } from "../src/core/meta/understand/snapshot.js";
import { E2BApi } from "../src/core/sandbox/e2b-api.js";
import { FAKE_E2B_API, FAKE_E2B_KEY, FakeE2BCloud, removeFakeCloud } from "./fixtures/fake-e2b.js";

const KERNEL = { identity: "sha256:test-runtime", tarball: async () => new TextEncoder().encode("runtime") };

function gitIn(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function recipe(over: Partial<Recipe>): Recipe {
	return { systemPackages: [], setup: [], checks: [], from: "detected", read: "Makefile", secrets: [], ...over };
}

describe("clean machines in the person's E2B account (D-100)", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let queueDir: string;
	let cloud: FakeE2BCloud;
	let commit: string;
	let logs: string[];

	function machines(key = FAKE_E2B_KEY): E2BCleanMachines {
		return new E2BCleanMachines({
			repo,
			repoKey: "repo-key",
			queueDir,
			agentDir,
			api: new E2BApi({ key, baseUrl: FAKE_E2B_API, fetch: cloud.fetch }),
			kernel: KERNEL,
			fetch: cloud.fetch,
			log: (line) => logs.push(line),
		});
	}

	function liveList(): unknown[] {
		const file = join(agentDir, "e2b", "live.json");
		return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as unknown[]) : [];
	}

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "understand-e2b-")));
		repo = join(root, "repo");
		agentDir = join(root, "agent");
		queueDir = join(agentDir, "supervisor", "local", "repo");
		mkdirSync(agentDir, { recursive: true });
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		gitIn(repo, "config", "user.name", "Test");
		gitIn(repo, "config", "user.email", "test@example.com");
		gitIn(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "Makefile"), "install:\n\tprintf ready > .installed\ntest:\n\ttest -f .installed\n");
		writeFileSync(join(repo, ".gitignore"), ".installed\n");
		gitIn(repo, "add", "-A");
		gitIn(repo, "commit", "-q", "-m", "base");
		commit = gitIn(repo, "rev-parse", "HEAD");
		cloud = new FakeE2BCloud(join(root, "cloud"));
		logs = [];
	});

	afterEach(() => {
		cloud.stopAll();
		removeFakeCloud(root);
	});

	it("sets the repository up, keeps a snapshot, and runs each check once in a fresh machine from it", async () => {
		const clean = machines();
		const tried = await clean.tryRecipe({
			commit,
			recipe: recipe({
				setup: ["printf ready > .installed"],
				checks: ['test "$(cat .installed)" = ready', "exit 3"],
			}),
		});
		if (tried.state !== "tried") throw new Error(tried.why);
		expect(tried.setupFailed).toBeUndefined();
		expect(tried.snapshotId).toMatch(/^snap-sbx-1:default$/u);
		expect(tried.checks.map((run) => [run.command, run.exitCode])).toEqual([
			['test "$(cat .installed)" = ready', 0],
			["exit 3", 3],
		]);
		expect(tried.costUsd).toBeGreaterThanOrEqual(0);
		// The snapshot is the queue's kind of template: kept with them, three per repository.
		expect(clean.hasSnapshot(tried.snapshotId ?? "")).toBe(true);
		expect(clean.hasSnapshot("snap-gone:default")).toBe(false);
		// The checks ran in a fresh sandbox from the snapshot, not in the one that was set up.
		const check = [...cloud.sandboxes.values()].find((sandbox) => sandbox.template === tried.snapshotId);
		expect(check).toBeDefined();
		expect(cloud.processes.some((process) => process.sandbox === check?.id && process.args.at(-1) === "exit 3")).toBe(
			true,
		);
		// Relay's Python runtime went into the snapshot, so a queue task can start from it (D-89).
		expect(cloud.processes.some((process) => (process.args.at(-1) ?? "").includes("relay-kernel.tar.gz"))).toBe(true);
		// No sandbox is left behind.
		expect([...cloud.sandboxes.values()].every((sandbox) => sandbox.killed)).toBe(true);
		expect(liveList()).toEqual([]);
	});

	it("says which setup command failed, with its output, and keeps no snapshot of it", async () => {
		const clean = machines();
		const tried = await clean.tryRecipe({
			commit,
			recipe: recipe({ setup: ["echo pg_config not found >&2 && exit 7"], checks: ["true"] }),
		});
		expect(tried).toMatchObject({
			state: "tried",
			setupFailed: { command: "echo pg_config not found >&2 && exit 7", exitCode: 7 },
			checks: [],
		});
		if (tried.state !== "tried") return;
		expect(tried.setupFailed?.output).toContain("pg_config not found");
		expect(tried.snapshotId).toBeUndefined();
		expect(cloud.snapshots.size).toBe(0);
		expect([...cloud.sandboxes.values()].every((sandbox) => sandbox.killed)).toBe(true);
	});

	it("tells trouble with E2B itself apart from the repository's setup", async () => {
		const tried = await machines("not-the-key").tryRecipe({
			commit,
			recipe: recipe({ setup: [], checks: ["true"] }),
		});
		expect(tried).toMatchObject({ state: "trouble" });
		if (tried.state !== "trouble") return;
		expect(tried.why).toBe(
			"E2B could not set up a clean machine: creating a sandbox failed: E2B did not accept the key in E2B_API_KEY",
		);
	});

	it("is unavailable without an E2B key, and says so in plain words", async () => {
		expect(await openE2BMachines({ repo, repoKey: "k", queueDir, agentDir, env: {}, kernel: KERNEL })).toEqual(
			process.platform === "win32"
				? { unavailable: "trying it in a clean E2B machine needs macOS or Linux here" }
				: { unavailable: "no E2B key is set (E2B_API_KEY), so it could not be tried in a clean machine" },
		);
		const opened = await openE2BMachines({
			repo,
			repoKey: "k",
			queueDir,
			agentDir,
			env: { E2B_API_KEY: FAKE_E2B_KEY, E2B_API_URL: FAKE_E2B_API },
			kernel: KERNEL,
		});
		expect("machines" in opened).toBe(true);
	});

	it("repairs a setup that fails in the clean machine once, from the model's reply, and keeps the repaired snapshot", async () => {
		writeFileSync(
			join(repo, "Makefile"),
			"install:\n\t@echo missing libfoo >&2 && exit 4\nprepare:\n\tprintf ready > .installed\ntest:\n\ttest -f .installed\n",
		);
		gitIn(repo, "add", "-A");
		gitIn(repo, "commit", "-q", "-m", "prepare");
		const asked: RepairRequest[] = [];
		const snapshots = new RunnableSnapshots({
			machines: async () => ({ machines: machines() }),
			model: {
				classify: async () => ({ error: "not asked", costUsd: 0 }),
				repair: async (request) => {
					asked.push(request);
					return {
						value: {
							fix: true,
							systemPackages: [],
							setup: ["make prepare"],
							checks: ["make test"],
							because: "prepare installs it",
						},
						costUsd: 0.002,
						model: "faux/light",
					};
				},
			},
			log: (line) => logs.push(line),
		});
		const answer = await snapshots.runnableFor({
			repo,
			projectKey: "local/repo",
			commit: gitIn(repo, "rev-parse", "HEAD"),
			queueDir,
			budgetLeftUsd: 5,
		});
		expect(asked).toHaveLength(1);
		expect(asked[0]?.failed).toMatchObject({ stage: "setup", run: { command: "make install" } });
		expect(asked[0]?.failed.run.output).toContain("missing libfoo");
		expect(answer.runnable).toMatchObject({ ok: true, setup: ["make prepare"], checks: ["make test"] });
		expect(readSnapshotRecord(queueDir)).toMatchObject({
			repaired: true,
			tries: [{ setupFailed: { command: "make install" } }, {}],
		});
		expect([...cloud.sandboxes.values()].every((sandbox) => sandbox.killed)).toBe(true);
		expect(liveList()).toEqual([]);
	});

	it("finds a repository runnable from its Makefile, and reuses the snapshot while its setup files are unchanged", async () => {
		const snapshots = new RunnableSnapshots({
			machines: async () => ({ machines: machines() }),
			log: (line) => logs.push(line),
		});
		const answer = await snapshots.runnableFor({
			repo,
			projectKey: "local/repo",
			commit,
			queueDir,
			budgetLeftUsd: 5,
		});
		expect(answer).toMatchObject({
			made: true,
			runnable: {
				ok: true,
				checks: ["make test"],
				setup: ["make install"],
				snapshotId: expect.stringMatching(/^snap-/u),
			},
		});
		expect(readSnapshotRecord(queueDir)).toMatchObject({ ok: true, from: "detected", read: "Makefile" });
		const sandboxes = cloud.sandboxes.size;
		writeFileSync(join(repo, "README.md"), "docs\n");
		gitIn(repo, "add", "-A");
		gitIn(repo, "commit", "-q", "-m", "docs");
		const later = await snapshots.runnableFor({
			repo,
			projectKey: "local/repo",
			commit: gitIn(repo, "rev-parse", "HEAD"),
			queueDir,
			budgetLeftUsd: 5,
		});
		expect(later).toMatchObject({ reused: true, costUsd: 0, runnable: answer.runnable });
		expect(cloud.sandboxes.size).toBe(sandboxes);
		expect(liveList()).toEqual([]);
		expect(
			logs.some((line) => line.startsWith("this repository runs in a clean machine: 1 of 1 checks pass there")),
		).toBe(true);
	});
});
