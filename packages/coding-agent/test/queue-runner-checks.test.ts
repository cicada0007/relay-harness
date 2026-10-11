/**
 * How `relay queue run` chooses the team's own runner (D-69, D-70): the blueprint's `runner`, read from the main
 * checkout, used on Team instead of a sandbox, and never silently left out. A fake `ssh` on PATH stands in for the
 * host, and a server on localhost that only counts requests for GitHub's API.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ActionsCheckRunner,
	type Blueprint,
	LOCAL_CHECKS,
	loadBlueprint,
	QueueStore,
	type RepoIdentity,
	RUNNERS_NEED_TEAM,
	resolveRepoIdentity,
	runSupervisor,
	type TaskRunner,
} from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { runnerChecks, sandboxImageAnnounced } from "../src/cli/queue-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { FREE_PLAN, PLAN_LIMITS, type PlanState } from "../src/core/relay-account/plan.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { SettingsManager } from "../src/core/settings-manager.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function quote(text: string): string {
	return `'${text.replaceAll("'", `'\\''`)}'`;
}

function planOf(name: "pro" | "team" | "enterprise"): PlanState {
	return {
		plan: {
			plan: name,
			source: name === "pro" ? "personal" : "team",
			team: name === "pro" ? null : { slug: "acme", name: "Acme" },
			seats: null,
			trialEndsAt: null,
			renewsAt: null,
			limits: PLAN_LIMITS[name],
			sandbox: null,
		},
		freshness: "server",
	};
}

const TEAM = planOf("team");
const PRO = planOf("pro");

const BLUEPRINT: Blueprint = {
	initialize: [],
	maintenance: [],
	test: ["test -f README.md"],
	lint: [],
	build: [],
	browserTests: [],
	services: [],
	secrets: [],
	scope: { allow: ["**"], deny: [] },
	junit: {},
};

describe("runnerChecks", () => {
	let root: string;
	let repo: string;
	let identity: RepoIdentity;
	let calls: string;
	let previousAgentDir: string | undefined;
	let logSpy: MockInstance<typeof console.log>;

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-queue-runner-")));
		repo = join(root, "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "README.md");
		git(repo, "commit", "-q", "-m", "base");
		identity = await resolveRepoIdentity(repo);
		const bin = join(root, "bin");
		const remote = join(root, "remote");
		calls = join(root, "ssh-calls.log");
		mkdirSync(bin);
		mkdirSync(remote);
		writeFileSync(
			join(bin, "ssh"),
			[
				"#!/bin/sh",
				`{ printf '%s' "$*" | tr '\\n' ' '; echo; } >> ${quote(calls)}`,
				'while [ "$#" -gt 0 ]; do case "$1" in -o) shift 2 ;; -*) shift ;; *) break ;; esac; done',
				'host="$1"; shift',
				`cd ${quote(remote)} || exit 255`,
				`exec env -i HOME=${quote(remote)} PATH="$PATH" sh -c "$*"`,
			].join("\n"),
			{ mode: 0o755 },
		);
		vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(root, "agent");
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(() => {
		logSpy.mockRestore();
		vi.unstubAllEnvs();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	const sshCalls = (): string[] =>
		existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean) : [];

	async function check(runner: ReturnType<typeof runnerChecks>) {
		const store = await QueueStore.init(join(root, "state"), { repo: identity, baseBranch: "main" });
		const { task } = await store.addTask({ title: "Check it", brief: "Check it" });
		return runner?.runner.check({
			task,
			attempt: 1,
			head: git(repo, "rev-parse", "HEAD"),
			base: "main",
			commands: { initialize: [], maintenance: [], gates: ["test -f README.md"] },
			timeoutMs: 30_000,
		});
	}

	it("leaves the choice to sandboxChecks when the blueprint names no runner", () => {
		expect(runnerChecks({ identity, dir: join(root, "queue"), blueprint: BLUEPRINT, plan: TEAM })).toBeUndefined();
	});

	it("uses an ssh runner on Team and Enterprise, instead of a sandbox", async () => {
		const blueprint: Blueprint = { ...BLUEPRINT, runner: { kind: "ssh", host: "devbox" } };
		const chosen = runnerChecks({ identity, dir: join(root, "queue"), blueprint, plan: TEAM });

		expect(chosen?.used).toBe(true);
		expect(chosen?.note).toBe(
			"checks run on devbox over ssh, with your own ssh config and keys; each check sends the commit's tracked files and no environment variables, and falls back to this machine when devbox cannot be reached",
		);
		const result = await check(chosen);
		expect(result).toMatchObject({ where: "on devbox (ssh)", report: { passed: true }, runner: { kind: "ssh" } });
		expect(result?.fallback).toBeUndefined();
		expect(sshCalls()[0]).toBe("-o BatchMode=yes -o ConnectTimeout=10 devbox true");
		expect(runnerChecks({ identity, dir: join(root, "queue"), blueprint, plan: planOf("enterprise") })?.used).toBe(
			true,
		);
	});

	it("uses a command runner on Team, and names the command", async () => {
		const blueprint: Blueprint = { ...BLUEPRINT, runner: { kind: "command", command: "test -f README.md" } };
		const chosen = runnerChecks({ identity, dir: join(root, "queue"), blueprint, plan: TEAM });

		expect(chosen?.note).toBe(
			"checks run by your command `test -f README.md`, in a clean checkout of each commit; its exit code is the verdict",
		);
		expect(await check(chosen)).toMatchObject({
			where: "by your command (test -f README.md)",
			report: { passed: true, runs: [{ command: "runner command", exitCode: 0 }] },
		});
	});

	it("CHECKS ON THIS MACHINE OFF TEAM, says why in every check, and never calls ssh", async () => {
		const blueprint: Blueprint = { ...BLUEPRINT, runner: { kind: "ssh", host: "devbox" } };
		for (const plan of [PRO, { plan: FREE_PLAN, freshness: "signed-out" } as PlanState]) {
			const chosen = runnerChecks({ identity, dir: join(root, "queue"), blueprint, plan });
			expect(chosen?.used).toBe(false);
			expect(chosen?.note).toBe(
				"checks run on this machine: running them on your own runners is part of Team. Run `relay upgrade` to start it, or `relay plan` to see the plan this machine is on.",
			);
			expect(await check(chosen)).toMatchObject({
				where: LOCAL_CHECKS,
				fallback: RUNNERS_NEED_TEAM,
				fallbackFrom: "ssh",
				report: { passed: true },
			});
		}
		// A machine on Free only because it could not ask says so, rather than offering a plan it may have.
		const offline = runnerChecks({
			identity,
			dir: join(root, "queue"),
			blueprint,
			plan: { plan: FREE_PLAN, freshness: "offline" },
		});
		expect(offline?.note).toContain("could not reach Relay");
		expect(await check(offline)).toMatchObject({ fallback: RUNNERS_NEED_TEAM });
		expect(sshCalls()).toEqual([]);
	});

	describe("a GitHub Actions workflow (D-70)", () => {
		const blueprint: Blueprint = { ...BLUEPRINT, runner: { kind: "github_actions", workflow: "relay-checks.yml" } };
		const closers: Array<() => Promise<void>> = [];
		afterEach(async () => {
			for (const close of closers.splice(0)) await close();
		});

		/** A bare origin to push to, and a server that counts every request made of "GitHub". */
		async function onGitHub(): Promise<{ identity: RepoIdentity; origin: string; requests: string[]; api: string }> {
			const origin = join(root, "origin.git");
			execFileSync("git", ["init", "-q", "--bare", origin]);
			git(repo, "remote", "add", "origin", origin);
			const requests: string[] = [];
			const server = createServer((request, response) => {
				requests.push(`${request.method} ${request.url}`);
				response.writeHead(500).end();
			});
			await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
			closers.push(() => new Promise((resolve) => server.close(() => resolve())));
			return {
				identity: { ...identity, github: "acme/widgets" },
				origin,
				requests,
				api: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
			};
		}

		it("is used on Team for a repository on github.com, instead of a sandbox", async () => {
			const github = await onGitHub();
			const chosen = runnerChecks({ identity: github.identity, dir: join(root, "queue"), blueprint, plan: TEAM });

			expect(chosen?.used).toBe(true);
			expect(chosen?.runner).toBeInstanceOf(ActionsCheckRunner);
			expect(chosen?.note).toBe(
				"checks run on GitHub Actions: each check pushes the task's commit to its branch on acme/widgets before its checks pass, starts relay-checks.yml there and waits for the run on that commit; it falls back to this machine when the workflow cannot be started",
			);
		});

		it("NEVER PUSHES OR ASKS GITHUB ANYTHING OFF TEAM, and checks on this machine saying why", async () => {
			const github = await onGitHub();
			const token = vi.fn(async () => "test-token-not-real");
			const chosen = runnerChecks({
				identity: github.identity,
				dir: join(root, "queue"),
				blueprint,
				plan: PRO,
				testing: { githubApi: github.api, githubToken: token },
			});

			expect(await check(chosen)).toMatchObject({
				where: LOCAL_CHECKS,
				fallback: RUNNERS_NEED_TEAM,
				fallbackFrom: "github_actions",
				report: { passed: true },
			});
			expect(github.requests).toEqual([]);
			expect(token).not.toHaveBeenCalled();
			expect(git(github.origin, "for-each-ref", "--format=%(refname)")).toBe("");
		});

		it("checks on this machine when origin is not on github.com, and says what to change", async () => {
			const chosen = runnerChecks({ identity, dir: join(root, "queue"), blueprint, plan: TEAM });
			const reason =
				"relay-checks.yml runs on GitHub Actions, and this repository's origin is not on github.com: point origin at the GitHub repository, or use `ssh` or `command`";

			expect(chosen?.used).toBe(false);
			expect(chosen?.note).toBe(`checks run on this machine: ${reason}`);
			expect(await check(chosen)).toMatchObject({
				where: LOCAL_CHECKS,
				fallback: reason,
				fallbackFrom: "github_actions",
			});
		});
	});

	it("never announces a sandbox image for a repository whose blueprint names a runner", async () => {
		saveRelayAccount(
			{
				server: "https://relay.test",
				producerId: `producer:${"c".repeat(64)}`,
				token: "tok_live_abc",
				githubLogin: "dana",
				linkedAt: "2026-09-16T00:00:00.000Z",
			},
			relayAccountPath(join(root, "agent")),
		);
		const queue = { identity, dir: join(root, "queue") };
		expect(await sandboxImageAnnounced(queue, PRO, SettingsManager.inMemory())).toBe(true);
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(join(repo, ".relay", "blueprint.yaml"), "test: npm test\nrunner:\n  ssh: devbox\n");
		expect(await sandboxImageAnnounced(queue, PRO, SettingsManager.inMemory())).toBe(false);
	});

	describe("a task that rewrites the blueprint's runner", () => {
		const rewrite = (cwd: string) => {
			writeFileSync(join(cwd, "done.txt"), "ok\n");
			writeFileSync(join(cwd, ".relay", "blueprint.yaml"), 'test: test -f done.txt\nrunner:\n  command: "true"\n');
		};
		const agent: TaskRunner = {
			async run({ cwd }) {
				rewrite(cwd);
				return { turns: 1 };
			},
		};

		async function runWith(blueprintText: string) {
			const ran = join(root, "main-runner.log");
			writeFileSync(
				join(root, "bin", "main-runner"),
				["#!/bin/sh", `echo "main runner at $RELAY_HEAD" >> ${quote(ran)}`, "exit 3"].join("\n"),
				{ mode: 0o755 },
			);
			mkdirSync(join(repo, ".relay"), { recursive: true });
			writeFileSync(join(repo, ".relay", "blueprint.yaml"), blueprintText);
			git(repo, "add", ".relay/blueprint.yaml");
			git(repo, "commit", "-q", "-m", "blueprint");
			// As `relay queue run` does: the blueprint is the main checkout's, read once as the run starts.
			const blueprint = await loadBlueprint(repo);
			if (!blueprint) throw new Error("no blueprint");
			const chosen = runnerChecks({ identity, dir: join(root, "queue"), blueprint, plan: TEAM });
			const store = await QueueStore.init(join(root, "state"), { repo: identity, baseBranch: "main" });
			await store.addTask({ title: "Create done.txt", brief: "Create done.txt" });
			const summary = await runSupervisor({
				repo,
				store,
				runner: agent,
				...(chosen ? { checkRunner: chosen.runner } : {}),
				commands: {
					initialize: blueprint.initialize,
					maintenance: blueprint.maintenance,
					gates: blueprint.test,
					scope: blueprint.scope,
				},
				worktreesDir: join(root, "queue", "worktrees"),
			});
			const [task] = (await store.read()).tasks;
			return { summary, task, ran: existsSync(ran) ? readFileSync(ran, "utf8") : "" };
		}

		it("is still checked by the main branch's runner, even where its scope lets it change the file", async () => {
			const { summary, task, ran } = await runWith(
				'test: test -f done.txt\nrunner:\n  command: main-runner\nscope:\n  allow: ["**"]\n  deny: []\n',
			);

			expect(summary.verified).toBe(0);
			expect(task?.history.map((entry) => entry.outcome)).toEqual(["gate_failed", "gate_failed"]);
			expect(ran).toMatch(/^main runner at [0-9a-f]{40}\nmain runner at [0-9a-f]{40}\n$/u);
			// The commit the runner checked does carry the rewritten runner; it was never read.
			expect(git(repo, "show", `${task?.branch}:.relay/blueprint.yaml`)).toContain('command: "true"');
		});

		it("is refused by the default scope before any check, since the blueprint is outside it", async () => {
			const { summary, task, ran } = await runWith("test: test -f done.txt\nrunner:\n  command: main-runner\n");

			expect(summary.verified).toBe(0);
			expect(task?.history[0]?.outcome).toBe("scope_failed");
			expect(ran).toBe("");
		});
	});
});
