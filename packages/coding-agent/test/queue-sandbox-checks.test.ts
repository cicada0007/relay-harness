/**
 * How `relay queue run` chooses where checks run (D-50): in Relay's sandboxes when this machine is signed in and the
 * setting allows it, on this machine otherwise, and always with the reason said once at the start of the run.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Blueprint, LOCAL_CHECKS, QueueStore, type RepoIdentity, resolveRepoIdentity } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { sandboxChecks, sandboxImageAnnounced } from "../src/cli/queue-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { SANDBOX_IMAGE_FILE, sandboxImageSeen, startSandboxImage } from "../src/core/queue/sandbox-image.js";
import { FREE_PLAN, type PlanState } from "../src/core/relay-account/plan.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { BrokerClient } from "../src/core/sandbox/broker.js";
import { SandboxCheckRunner } from "../src/core/sandbox/check-runner.js";
import { SettingsManager } from "../src/core/settings-manager.js";

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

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

describe("sandboxChecks", () => {
	let root: string;
	let repo: string;
	let identity: RepoIdentity;
	let previousAgentDir: string | undefined;
	let logSpy: MockInstance<typeof console.log>;
	let server: Server | undefined;

	function signIn(url: string): void {
		saveRelayAccount(
			{
				server: url,
				producerId: `producer:${"c".repeat(64)}`,
				token: "tok_live_abc",
				githubLogin: "dana",
				linkedAt: "2026-09-16T00:00:00.000Z",
			},
			relayAccountPath(join(root, "agent")),
		);
	}

	beforeEach(async () => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-queue-sandbox-")));
		repo = join(root, "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		writeFileSync(join(repo, "README.md"), "base\n");
		git(repo, "add", "README.md");
		git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
		identity = await resolveRepoIdentity(repo);
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(root, "agent");
		logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
	});

	afterEach(async () => {
		logSpy.mockRestore();
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		const open = server;
		server = undefined;
		if (open) {
			await new Promise((resolve) => open.close(resolve));
		}
		rmSync(root, { recursive: true, force: true });
	});

	const choose = (settingsManager = SettingsManager.inMemory()) =>
		sandboxChecks({
			identity,
			dir: join(root, "queue"),
			blueprint: BLUEPRINT,
			settingsManager,
			onMinutes: () => {},
		});

	it("KEEPS CHECKS ON THIS MACHINE ON FREE, and says which plan runs them in a sandbox (D-63)", () => {
		/* The agent refuses before it asks. The broker refuses too (402
		   plan_required), and both are deliberate: this one keeps a Free run
		   from sending a repository's files to a service that will not run
		   them, and the broker's holds for a machine on an older build. */
		signIn("https://relay.test");
		const free = sandboxChecks({
			identity,
			dir: join(root, "queue"),
			blueprint: BLUEPRINT,
			settingsManager: SettingsManager.inMemory(),
			plan: {
				plan: {
					plan: "free",
					source: "none",
					team: null,
					seats: null,
					trialEndsAt: null,
					renewsAt: null,
					limits: { queueRepositories: 1, unattended: false, router: false, sandboxChecks: false, runners: false },
					sandbox: null,
				},
				freshness: "server",
			},
			onMinutes: () => {},
		});

		expect(free.runner).toBeUndefined();
		expect(free.note).toContain("checks run on this machine");
		expect(free.note).toContain("is part of Pro");
		expect(free.note).toContain("relay upgrade");
	});

	it("says Relay could not be reached, not that the plan lacks it, on a machine that fell back to Free", () => {
		signIn("https://relay.test");
		const offline = sandboxChecks({
			identity,
			dir: join(root, "queue"),
			blueprint: BLUEPRINT,
			settingsManager: SettingsManager.inMemory(),
			plan: { plan: FREE_PLAN, freshness: "offline" },
			onMinutes: () => {},
		});

		expect(offline.runner).toBeUndefined();
		expect(offline.note).toContain("checks run on this machine");
		expect(offline.note).toContain("could not reach Relay");
		expect(offline.note).toContain("relay plan --refresh");
		expect(offline.note).not.toContain("relay upgrade");
	});

	it("keeps checks on this machine when it is not signed in, or the setting is off", () => {
		const signedOut = choose();
		signIn("https://relay.test");
		const turnedOff = choose(SettingsManager.inMemory({ sandboxChecks: false }));

		expect(signedOut.runner).toBeUndefined();
		expect(signedOut.note).toBe(
			"checks run on this machine: sign in with /account login to run them in Relay sandboxes",
		);
		expect(turnedOff.runner).toBeUndefined();
		expect(turnedOff.note).toBe("checks run on this machine: sandboxChecks is off in settings");
	});

	it("asks the signed-in server for sandboxes, and checks on this machine when it has none", async () => {
		const requests: { url?: string; authorization?: string; body: string }[] = [];
		server = createServer((request, response) => {
			let body = "";
			request.on("data", (chunk: Buffer) => {
				body += chunk.toString("utf8");
			});
			request.on("end", () => {
				requests.push({ url: request.url, authorization: request.headers.authorization, body });
				response.writeHead(404, { "content-type": "application/json" }).end('{"error":"not_found"}');
			});
		});
		const listening = server;
		await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
		const origin = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;
		signIn(origin);
		const store = await QueueStore.init(join(root, "state"), { repo: identity, baseBranch: "main" });
		const { task } = await store.addTask({ title: "Check it", brief: "Check it" });

		const chosen = choose();
		const result = await chosen.runner?.check({
			task,
			attempt: 1,
			head: git(repo, "rev-parse", "HEAD"),
			base: "main",
			commands: { initialize: [], maintenance: [], gates: ["test -f README.md"] },
			timeoutMs: 30_000,
		});

		expect(chosen.note).toBe(
			`checks run in Relay sandboxes (${origin}); each check sends the commit's tracked files and its diff to E2B, and falls back to this machine when a sandbox cannot be had`,
		);
		expect(result).toMatchObject({
			where: LOCAL_CHECKS,
			fallback: "this Relay server has no sandbox service",
			report: { passed: true },
		});
		expect(requests).toHaveLength(1);
		expect(requests[0]?.url).toBe("/api/sandbox/templates");
		expect(requests[0]?.authorization).toBe("Bearer tok_live_abc");
		const body = JSON.parse(requests[0]?.body ?? "{}") as { repo?: string; key?: string };
		expect(body.repo).toMatch(/^[0-9a-f]{64}$/u);
		expect(body.key).toMatch(/^[0-9a-f]{64}$/u);
		expect(Object.keys(body).sort()).toEqual(["key", "repo"]);
	});
	const PRO: PlanState = {
		plan: {
			plan: "pro",
			source: "personal",
			team: null,
			seats: null,
			trialEndsAt: null,
			renewsAt: null,
			limits: { queueRepositories: null, unattended: true, router: true, sandboxChecks: true, runners: false },
			sandbox: null,
		},
		freshness: "server",
	};

	it("says at the first unattended run's terminal that the sandbox image is being built, only where checks use one (REPO-10)", async () => {
		const queue = { identity, dir: join(root, "queue") };
		const settings = () => SettingsManager.inMemory();

		// Signed out, or on Free, checks never use a sandbox, so nothing is built.
		expect(await sandboxImageAnnounced(queue, PRO, settings())).toBe(false);
		signIn("https://relay.test");
		expect(await sandboxImageAnnounced(queue, { plan: FREE_PLAN, freshness: "server" }, settings())).toBe(false);
		expect(await sandboxImageAnnounced(queue, PRO, SettingsManager.inMemory({ sandboxChecks: false }))).toBe(false);
		expect(await sandboxImageAnnounced(queue, PRO, settings())).toBe(true);

		// A blueprint that names secrets keeps every check on this machine (D-50).
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(join(repo, ".relay", "blueprint.yaml"), "test: npm test\nsecrets: [DATABASE_URL]\n");
		expect(await sandboxImageAnnounced(queue, PRO, settings())).toBe(false);
		rmSync(join(repo, ".relay"), { recursive: true });

		// Once a run has seen the image ready, the terminal says nothing more.
		const lines: string[] = [];
		const runner = new SandboxCheckRunner({
			repo,
			worktreesDir: join(root, "queue", "worktrees"),
			repoKey: "repo-key",
			broker: new BrokerClient({
				server: "https://relay.test",
				token: "tok_live_abc",
				fetch: async () =>
					new Response(
						JSON.stringify({
							state: "ready",
							template: {
								id: "tpl-1",
								snapshot_id: "tpl-1-snap:default",
								commit: git(repo, "rev-parse", "HEAD"),
							},
						}),
						{ status: 200 },
					),
			}),
			secrets: [],
			log: (line) => lines.push(line),
		});
		mkdirSync(queue.dir, { recursive: true });
		const build = await startSandboxImage({
			runner,
			repo,
			baseBranch: "main",
			queueDir: queue.dir,
			commands: { initialize: [], maintenance: [], gates: ["test -f README.md"] },
			log: (line) => lines.push(line),
		});
		await build?.done;

		expect(lines).toEqual([]);
		expect(sandboxImageSeen(queue.dir)).toBe(true);
		expect(JSON.parse(readFileSync(join(queue.dir, SANDBOX_IMAGE_FILE), "utf8"))).toMatchObject({
			snapshot: "tpl-1-snap:default",
		});
		expect(await sandboxImageAnnounced(queue, PRO, settings())).toBe(false);
	});
});
