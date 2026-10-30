/**
 * The redesign's E8 (D-98 and D-101, amended 30 Oct 2026): every arm on this machine in its own sandboxed copy, with
 * its own port and a clean environment, no network for Codex unless the person says so, Claude Code in its own
 * sandbox, and Codex on the starting table (for hard tasks; for every task since decision 10, 30 Oct 2026).
 *
 * The harnesses are the fake `claude` and `codex` (`fixtures/fake-harnesses.ts`), which write the arguments and the
 * environment they were started with to `$HOME/<name>-call.json`, and a fake declared harness written here that does
 * the same. Nothing reaches a model, the network, E2B or GitHub.
 */

import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { relayArch } from "../src/core/arch/arch.js";
import type { RelayArch } from "../src/core/arch/schema.js";
import { cliArmDriver } from "../src/core/meta/arms/cli-arm.js";
import { declaredArmDriver, parseHarnessDeclaration } from "../src/core/meta/arms/declared.js";
import { CLAUDE_CODE, CODEX } from "../src/core/meta/arms/harnesses.js";
import { ARM_PORT_BASE, ArmPortBlocks, type ArmPorts } from "../src/core/meta/arms/ports.js";
import { armTask } from "../src/core/meta/arms/relay-arm.js";
import { createRunArms } from "../src/core/meta/arms/run-arms.js";
import {
	ARM_ENV_BASE,
	ARM_ENV_HARNESS,
	armEnvironment,
	CREDENTIAL_FILES,
	CREDENTIAL_FOLDERS,
	claudeSandboxSettings,
	nameMatches,
} from "../src/core/meta/arms/sandbox.js";
import { armBaseCommit } from "../src/core/meta/arms/worktrees.js";
import { harnessUsability } from "../src/core/meta/router/harnesses.js";
import { createRoute } from "../src/core/meta/router/route.js";
import { routerRules, startingHarnessIds } from "../src/core/meta/router/table.js";
import type { ArmSpec, HarnessId, MetaTask, RoutePlan, TaskProfile } from "../src/core/meta/types.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { installFakeHarnesses } from "./fixtures/fake-harnesses.js";

const PROFILE: TaskProfile = {
	kind: "other",
	difficulty: "medium",
	runnable: { ok: true, checks: [] },
	reason: "a test",
};

/** What a person's shell may hold: the secrets no arm should see, and what a repository's `.env` holds. */
const SECRETS = {
	GITHUB_TOKEN: "ghp_secret",
	GH_TOKEN: "gho_secret",
	NPM_TOKEN: "npm_secret",
	AWS_SECRET_ACCESS_KEY: "aws_secret",
	SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
	ANTHROPIC_API_KEY: "sk-ant-secret",
	OPENAI_API_KEY: "sk-openai-secret",
	E2B_API_KEY: "e2b_secret",
	// As a repository's .env would hold them, had something loaded it.
	DATABASE_URL: "postgres://user:pass@db/app",
	STRIPE_SECRET_KEY: "sk_live_secret",
	PORT: "3000",
};

/** The names a child process saw, less the one macOS adds to every process (`__CF_USER_TEXT_ENCODING`). */
function names(env: Record<string, string>): string[] {
	return Object.keys(env)
		.filter((name) => name !== "__CF_USER_TEXT_ENCODING")
		.sort();
}

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function arm(id: string, harness: ArmSpec["harness"], extra: Partial<ArmSpec> = {}): ArmSpec {
	return { id, harness, model: "default", strategy: "direct", budgetUsd: 1, where: "local", ...extra };
}

function plan(arms: ArmSpec[]): RoutePlan {
	return { arms, budgetUsd: arms.length, reason: "a test" };
}

describe("an arm's clean environment (E8)", () => {
	it("keeps the allow-list's names, the harness's own login and the person's names, and nothing else", () => {
		const from: NodeJS.ProcessEnv = {
			PATH: "/usr/bin:/bin",
			HOME: "/home/me",
			USER: "me",
			LANG: "en_GB.UTF-8",
			LC_ALL: "en_GB.UTF-8",
			TMPDIR: "/tmp/me",
			HTTPS_PROXY: "http://proxy:8080",
			NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
			CLAUDE_CONFIG_DIR: "/home/me/.claude",
			CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-subscription",
			CODEX_HOME: "/home/me/.codex",
			MY_SERVICE_URL: "http://localhost:9000",
			MY_SERVICE_TOKEN: "allowed-by-the-person",
			...SECRETS,
		};
		const ports: ArmPorts = { port: 4111, last: 4120, release: () => {} };
		const claude = armEnvironment({ from, harness: ARM_ENV_HARNESS["claude-code"], ports });
		expect(claude).toEqual({
			PATH: "/usr/bin:/bin",
			HOME: "/home/me",
			USER: "me",
			LANG: "en_GB.UTF-8",
			LC_ALL: "en_GB.UTF-8",
			TMPDIR: "/tmp/me",
			HTTPS_PROXY: "http://proxy:8080",
			NODE_EXTRA_CA_CERTS: "/etc/ca.pem",
			CLAUDE_CONFIG_DIR: "/home/me/.claude",
			CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat-subscription",
			// Its own port, never the one the person's shell holds.
			PORT: "4111",
			RELAY_ARM_PORTS: "4111-4120",
		});
		// Codex gets its own home, not Claude Code's login, and no key either.
		const codex = armEnvironment({ from, harness: ARM_ENV_HARNESS.codex });
		expect(codex.CODEX_HOME).toBe("/home/me/.codex");
		expect(codex.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
		expect(codex.OPENAI_API_KEY).toBeUndefined();
		// Without a block of ports, no PORT at all: not even the person's.
		expect(codex.PORT).toBeUndefined();
		// The person's own allow-list: a name, or a prefix ending in *.
		const allowed = armEnvironment({ from, allowed: ["MY_SERVICE_*", "NPM_TOKEN"] });
		expect(allowed.MY_SERVICE_URL).toBe("http://localhost:9000");
		expect(allowed.MY_SERVICE_TOKEN).toBe("allowed-by-the-person");
		expect(allowed.NPM_TOKEN).toBe("npm_secret");
		expect(allowed.GITHUB_TOKEN).toBeUndefined();
		for (const env of [claude, codex]) {
			for (const name of Object.keys(SECRETS)) {
				if (name !== "PORT") expect(env[name]).toBeUndefined();
			}
		}
		expect(nameMatches("LC_*", "LC_CTYPE")).toBe(true);
		expect(nameMatches("*", "ANYTHING")).toBe(false);
		expect(nameMatches("path", "PATH", true)).toBe(true);
		expect(ARM_ENV_BASE).not.toContain("SSH_AUTH_SOCK");
	});

	it("reads the person's allow-list and network setting from the global settings only", () => {
		const settings = SettingsManager.inMemory({
			meta: { armEnv: ["NPM_TOKEN", "MY_*", "bad name", 3 as never], armNetwork: true },
		});
		expect(settings.getMetaArmEnv()).toEqual(["NPM_TOKEN", "MY_*"]);
		expect(settings.getMetaArmNetwork()).toBe(true);
		expect(SettingsManager.inMemory({}).getMetaArmNetwork()).toBe(false);
		expect(SettingsManager.inMemory({}).getMetaArmEnv()).toEqual([]);
	});
});

describe("Claude Code's and Codex's sandboxes, and each arm's port (E8)", () => {
	let root: string;
	let repo: string;
	let home: string;
	let bin: string;
	let task: MetaTask;

	beforeEach(async () => {
		root = mkdtempSync(join(tmpdir(), "meta-sandbox-"));
		repo = join(root, "repo");
		home = join(root, "home");
		bin = join(root, "bin");
		mkdirSync(home, { recursive: true });
		installFakeHarnesses(bin);
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		git(repo, "config", "user.name", "Test");
		git(repo, "config", "user.email", "test@example.com");
		git(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "base\n");
		writeFileSync(join(repo, ".gitignore"), ".env\n");
		git(repo, "add", "-A");
		git(repo, "commit", "-q", "-m", "base");
		// The person's own .env at the repository's root, which no arm's copy or environment may carry.
		writeFileSync(join(repo, ".env"), "DATABASE_URL=postgres://user:pass@db/app\n");
		task = {
			id: "t0001",
			repoDir: repo,
			projectKey: "local/repo",
			request: "Write the files",
			baseCommit: await armBaseCommit(repo),
			budgetUsd: 3,
		};
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
	});

	/** The person's shell: the fakes first on PATH, secrets and all. */
	function shell(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
		return {
			PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}/usr/bin${delimiter}/bin`,
			HOME: home,
			...SECRETS,
			...extra,
		};
	}

	function call(name: "claude" | "codex"): { args: string[]; env: Record<string, string>; cwd: string } {
		return JSON.parse(readFileSync(join(home, `${name}-call.json`), "utf8"));
	}

	it("starts Claude Code with its own sandbox, nothing of the web, and only the allow-listed environment", async () => {
		const [attempt] = await createRunArms({
			dir: join(root, "arms"),
			drivers: { "claude-code": cliArmDriver({ harness: CLAUDE_CODE, env: shell() }) },
			ports: new ArmPortBlocks({ dir: join(root, "ports"), isFree: async () => true }),
		})(task, PROFILE, plan([arm("a1", "claude-code")]));
		expect(attempt?.ending).toBe("finished");
		const { args, env, cwd } = call("claude");
		// The fake reports process.cwd(), which the system resolves: under a temp folder reached through a link (macOS's
		// /tmp is /private/tmp) it is the same folder by its real path.
		expect(cwd).toBe(realpathSync(attempt?.worktree ?? ""));
		expect(args.slice(2)).toEqual([
			"--output-format",
			"stream-json",
			"--verbose",
			"--permission-mode",
			"acceptEdits",
			"--allowedTools",
			"Bash",
			"--disallowedTools",
			"WebFetch",
			"WebSearch",
			"--settings",
			JSON.stringify(claudeSandboxSettings()),
			"--no-session-persistence",
			"--max-budget-usd",
			"1.00",
		]);
		const settings = JSON.parse(args[args.indexOf("--settings") + 1] ?? "{}");
		// Its commands in its sandbox, never out of it, on no domain; a dev server may listen on its own port.
		expect(settings.sandbox).toMatchObject({
			enabled: true,
			autoAllowBashIfSandboxed: true,
			allowUnsandboxedCommands: false,
			network: { allowLocalBinding: true },
		});
		expect(settings.sandbox.network.allowedDomains).toBeUndefined();
		expect(settings.sandbox.filesystem.denyRead).toEqual([...CREDENTIAL_FOLDERS, ...CREDENTIAL_FILES]);
		expect(settings.sandbox.filesystem.denyRead).toContain("~/.ssh");
		expect(settings.permissions.deny).toEqual(
			expect.arrayContaining(["WebFetch", "WebSearch", "Read(~/.ssh/**)", "Read(~/.netrc)", "Read(**/.env)"]),
		);
		// Its environment: PATH, HOME and its own port; no token, key or socket of the person's shell.
		expect(names(env)).toEqual(["HOME", "PATH", "PORT", "RELAY_ARM_PORTS"]);
		expect(env.PORT).toBe(String(ARM_PORT_BASE));
		// Its copy is a fresh worktree: the .env the repository does not track is not in it.
		expect(existsSync(join(cwd, ".env"))).toBe(false);
		// Its prompt says which port is its own.
		expect(args[1]).toContain(`listen on port ${ARM_PORT_BASE} (it is in $PORT); ports 4101 to 4110 are yours`);
	});

	it("starts Codex with no network unless the person's setting allows it, and only the allow-listed environment", async () => {
		const run = (network: boolean) =>
			createRunArms({
				dir: join(root, network ? "arms-net" : "arms"),
				drivers: {
					codex: cliArmDriver({ harness: CODEX, env: shell({ CODEX_HOME: join(home, ".codex") }), network }),
				},
				ports: new ArmPortBlocks({ dir: join(root, "ports"), isFree: async () => true }),
			})(task, PROFILE, plan([arm("a1", "codex")]));
		const [off] = await run(false);
		expect(off?.ending).toBe("finished");
		const first = call("codex");
		expect(first.args.slice(0, -1)).toEqual([
			"exec",
			"--json",
			"--cd",
			off?.worktree,
			"--sandbox",
			"workspace-write",
			"-c",
			"sandbox_workspace_write.network_access=false",
			"-c",
			'web_search="disabled"',
			"--ephemeral",
		]);
		expect(names(first.env)).toEqual(["CODEX_HOME", "HOME", "PATH", "PORT", "RELAY_ARM_PORTS"]);
		expect(first.env.OPENAI_API_KEY).toBeUndefined();
		const [on] = await run(true);
		expect(on?.ending).toBe("finished");
		expect(call("codex").args).toContain("sandbox_workspace_write.network_access=true");
		// With the network on, its web search is its own again.
		expect(call("codex").args).not.toContain('web_search="disabled"');
	});

	it("gives two arms working at once ports of their own, and gives them back when they end", async () => {
		const ports = new ArmPortBlocks({ dir: join(root, "ports"), isFree: async () => true });
		const env = shell({ FAKE_CLAUDE_MODE: "file", FAKE_CLAUDE_DELAY_MS: "300" });
		const attempts = await createRunArms({
			dir: join(root, "arms"),
			drivers: {
				"claude-code": cliArmDriver({ harness: CLAUDE_CODE, env, allowEnv: ["FAKE_*"] }),
				codex: cliArmDriver({ harness: CODEX, env, allowEnv: ["FAKE_*"] }),
			},
			ports,
		})(task, PROFILE, plan([arm("a1", "claude-code"), arm("a2", "codex")]));
		expect(attempts.map((attempt) => attempt.ending)).toEqual(["finished", "finished"]);
		const claude = call("claude").env;
		const codex = call("codex").env;
		expect(claude.PORT).not.toBe(codex.PORT);
		expect(new Set([claude.RELAY_ARM_PORTS, codex.RELAY_ARM_PORTS])).toEqual(new Set(["4101-4110", "4111-4120"]));
		// Each prompt names its own port.
		expect(call("claude").args[1]).toContain(`listen on port ${claude.PORT} `);
		// Both blocks were given back: the next arm starts at the first again.
		const next = await ports.take("next");
		expect(next?.port).toBe(ARM_PORT_BASE);
		next?.release();
	});

	it("shares the blocks with every Relay process here, takes back a gone one's, and passes over a port in use", async () => {
		const dir = join(root, "ports");
		mkdirSync(dir, { recursive: true });
		// Another live process holds the first block; a process that is gone held the second.
		writeFileSync(join(dir, "block-0.json"), JSON.stringify({ pid: process.ppid, what: "another run", at: 1 }));
		writeFileSync(join(dir, "block-1.json"), JSON.stringify({ pid: 999_999_999, what: "a gone run", at: 1 }));
		const pool = new ArmPortBlocks({ dir, alive: (pid) => pid === process.ppid, isFree: async () => true });
		const taken = await pool.take("t0001's arm a1");
		expect(taken?.port).toBe(4111);
		expect(JSON.parse(readFileSync(join(dir, "block-1.json"), "utf8"))).toMatchObject({
			pid: process.pid,
			what: "t0001's arm a1",
		});
		// A second pool of the same folder in this process never hands out the same block.
		const again = await new ArmPortBlocks({
			dir,
			alive: (pid) => pid === process.ppid,
			isFree: async () => true,
		}).take("t0002's arm a1");
		expect(again?.port).toBe(4121);
		taken?.release();
		again?.release();
		expect(existsSync(join(dir, "block-1.json"))).toBe(false);
		expect(existsSync(join(dir, "block-0.json"))).toBe(true);

		// A port something else listens on is passed over, for real.
		const server: Server = createServer();
		const busy = await new Promise<number>((resolve) =>
			server.listen({ port: 0, host: "127.0.0.1" }, () => resolve((server.address() as { port: number }).port)),
		);
		try {
			const own = new ArmPortBlocks({ base: busy, block: 1, blocks: 3 });
			const free = await own.take("t0003's arm a1");
			expect(free?.port).toBe(busy + 1);
			free?.release();
		} finally {
			await new Promise<void>((resolve) => server.close(() => resolve()));
		}
		// When every block is taken, there is none, and the arm works without.
		const one = new ArmPortBlocks({ base: 4900, block: 10, blocks: 1, isFree: async () => true });
		const only = await one.take("x");
		expect(await one.take("y")).toBeUndefined();
		only?.release();
	});

	it("says the port in a Relay arm's brief", () => {
		const brief = armTask(
			{
				id: "t0001",
				title: "x",
				brief: "Do it",
				budgets: { turns: 3 },
			} as never,
			arm("a1", "relay"),
			{ port: 4131, last: 4140, release: () => {} },
		).brief;
		expect(brief).toContain("listen on port 4131 (it is in $PORT); ports 4131 to 4140 are yours");
	});

	it("gives a declared harness the clean environment, its own declared names and its port", async () => {
		const agent = join(bin, "envagent");
		writeFileSync(
			agent,
			`#!/usr/bin/env node\nif (process.argv[2] === "--version") { console.log("1.0.0"); process.exit(0); }\nrequire("node:fs").writeFileSync(require("node:path").join(process.env.HOME, "envagent-call.json"), JSON.stringify(process.env));\n`,
		);
		chmodSync(agent, 0o755);
		const harness = parseHarnessDeclaration(
			{ name: "envagent", command: "envagent", env: ["OPENAI_API_KEY", "MY_*"] },
			"settings",
		);
		if (typeof harness === "string") throw new Error(harness);
		const [attempt] = await createRunArms({
			dir: join(root, "arms"),
			drivers: { [harness.id]: declaredArmDriver({ harness, env: shell({ MY_FLAG: "1" }) }) },
			ports: new ArmPortBlocks({ dir: join(root, "ports"), isFree: async () => true }),
		})(task, PROFILE, plan([arm("a1", harness.id)]));
		expect(attempt?.ending).toBe("finished");
		const env = JSON.parse(readFileSync(join(home, "envagent-call.json"), "utf8")) as Record<string, string>;
		expect(names(env)).toEqual(["HOME", "MY_FLAG", "OPENAI_API_KEY", "PATH", "PORT", "RELAY_ARM_PORTS"]);
		expect(parseHarnessDeclaration({ name: "x", command: "x", env: ["not a name"] }, "settings")).toBe(
			"x: env is not a list of variable names (a name, or a prefix ending in *)",
		);
	});
});

describe("Codex on the starting table (E8, decision 5; decision 10, race by default)", () => {
	const rules = routerRules(relayArch());

	it("is in relay.arch: the first arm of every row, Claude Code's otherwise, raced against Claude Code on hard tasks, started without being allowed", () => {
		for (const row of rules.table.filter((each) => each.difficulty.includes("hard"))) {
			const second = row.kinds?.includes("bug") ? "reproduce-first" : "plan-first";
			expect(row.arms).toEqual([
				{ harness: "codex", strategy: "direct", otherwise: { harness: "claude-code", strategy: second } },
				{ harness: "claude-code", strategy: "direct", otherwise: { harness: "codex", strategy: second } },
			]);
		}
		for (const row of rules.table.filter((each) => !each.difficulty.includes("hard"))) {
			expect(row.arms).toEqual([
				{ harness: "codex", strategy: "direct", otherwise: { harness: "claude-code", strategy: "direct" } },
			]);
		}
		// Relay's own arm is in no row: it takes a place only when neither can be used (route.ts).
		for (const row of rules.table) expect(row.arms.some((each) => each.harness === "relay")).toBe(false);
		expect(startingHarnessIds(rules)).toEqual(["claude-code", "codex"]);
	});

	it("is used once it is installed and signed in, with nothing allowed", async () => {
		const usability = await harnessUsability({
			probe: async (harness) => ({ installed: true, signedIn: harness === "codex" }),
			proven: new Set<HarnessId>(startingHarnessIds(rules)),
			allowed: new Set<HarnessId>(),
			allowCommand: "relay router allow",
		});
		expect(usability.codex).toEqual({ usable: true, why: "Codex is installed and signed in here" });
		const root = mkdtempSync(join(tmpdir(), "meta-sandbox-route-"));
		try {
			const route = createRoute({
				agentDir: root,
				probe: async () => ({ installed: true, signedIn: true }),
			});
			const task: MetaTask = {
				id: "t0001",
				repoDir: root,
				projectKey: "local/repo",
				request: "x",
				baseCommit: "a".repeat(40),
				budgetUsd: 10,
			};
			const hard = await route(task, { ...PROFILE, kind: "feature", difficulty: "hard" });
			expect(hard.arms.map((each) => each.harness)).toEqual(["claude-code", "codex"]);
			const medium = await route(task, { ...PROFILE, kind: "feature", difficulty: "medium" });
			expect(medium.arms.map((each) => each.harness)).toEqual(["codex"]);
			const signedOut = createRoute({
				agentDir: root,
				probe: async (harness) => ({ installed: true, signedIn: harness !== "codex" }),
			});
			const without = await signedOut(task, { ...PROFILE, kind: "feature", difficulty: "hard" });
			expect(without.arms.map((each) => `${each.harness}:${each.strategy}`)).toEqual([
				"claude-code:direct",
				"claude-code:plan-first",
			]);
			expect(without.reason).toContain(
				"Codex is not signed in here, so Claude Code planning first takes its place.",
			);
			// A row that names Codex as optional (the table before decision 10, pinned here) still leaves it out,
			// never replacing it, when it cannot be used.
			const arch = relayArch();
			const optional: RelayArch = {
				...arch,
				router: {
					...routerRules(arch),
					table: routerRules(arch).table.map((row) =>
						row.id === "hard"
							? {
									...row,
									arms: [
										{ harness: "relay", strategy: "direct" },
										{
											harness: "claude-code",
											strategy: "direct",
											otherwise: { harness: "relay", strategy: "plan-first" },
										},
										{ harness: "codex", strategy: "direct", optional: true },
									],
								}
							: row,
					),
				},
			};
			const signedOutOptional = createRoute({
				agentDir: root,
				arch: optional,
				probe: async (harness) => ({ installed: true, signedIn: harness !== "codex" }),
			});
			const left = await signedOutOptional(task, { ...PROFILE, kind: "feature", difficulty: "hard" });
			expect(left.arms.map((each) => each.harness)).toEqual(["relay", "claude-code"]);
			expect(left.reason).toContain("Codex is not signed in here, so it is left out.");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
