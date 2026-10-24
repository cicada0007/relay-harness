/**
 * D-100, amended 25 Oct 2026: where the runnable snapshot is made and what it keeps, against the fake E2B
 * (`fixtures/fake-e2b.ts`, whose sandboxes are local folders running their commands for real), a fake Relay sandbox
 * service on top of it (`fixtures/fake-broker.ts`), a fake Docker and real clean checkouts on this machine. Covered:
 * Relay's sandboxes for a signed-in machine without an E2B key (and the person's key first), the checks that need the
 * person's environment, secrets or services tried once more on this machine with no value kept, the template cost
 * measured from E2B's reported size (or marked as an estimate), and one older snapshot kept, the one before deleted in
 * the person's account and never in Relay's. Nothing reaches E2B, Relay, Docker or a model.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CommandOptions, DockerRunner, GateRun } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeRecord } from "../src/cli/queue-runnable.js";
import { type HereChecks, queueChecksHere } from "../src/core/meta/understand/here.js";
import {
	type CleanMachines,
	E2BCleanMachines,
	type MachineRun,
	type MachineTry,
	openE2BMachines,
} from "../src/core/meta/understand/machines.js";
import type { Recipe } from "../src/core/meta/understand/recipe.js";
import {
	makeSnapshot,
	RunnableSnapshots,
	readSnapshotRecord,
	recordPath,
	type SnapshotRecord,
	withOlder,
} from "../src/core/meta/understand/snapshot.js";
import { FREE_PLAN, PLAN_LIMITS, type PlanState } from "../src/core/relay-account/plan.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { E2BApi } from "../src/core/sandbox/e2b-api.js";
import { DEFAULT_SANDBOX_SIZE, sandboxUsd, usdText } from "../src/core/sandbox/e2b-pricing.js";
import { relaySandboxAccess } from "../src/core/sandbox/relay-sandboxes.js";
import { FAKE_RELAY_SERVER, FAKE_SIGN_IN_TOKEN, FakeBroker } from "./fixtures/fake-broker.js";
import { FAKE_E2B_API, FAKE_E2B_KEY, FakeE2BCloud, removeFakeCloud } from "./fixtures/fake-e2b.js";

const KERNEL = { identity: "sha256:test-runtime", tarball: async () => new TextEncoder().encode("runtime") };
const OWN_KEY = { E2B_API_KEY: FAKE_E2B_KEY, E2B_API_URL: FAKE_E2B_API };
/** A value the person keeps in relay env, which must never be written down. */
const SECRET = "postgres://shop:hunter2-very-secret@db.internal/shop";
const PRO: PlanState = { plan: { ...FREE_PLAN, plan: "pro", limits: PLAN_LIMITS.pro }, freshness: "cache" };
const FREE: PlanState = { plan: FREE_PLAN, freshness: "cache" };

function gitIn(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function recipe(over: Partial<Recipe>): Recipe {
	return {
		systemPackages: [],
		setup: [],
		checks: [],
		from: "blueprint",
		read: ".relay/blueprint.yaml",
		secrets: [],
		...over,
	};
}

function run(command: string, exitCode: number, output = ""): MachineRun {
	return { command, exitCode, timedOut: false, durationMs: 5, output };
}

/** A clean machine that runs nothing: a check whose command reads the environment fails there, as it would in E2B. */
class NoEnvMachines implements CleanMachines {
	readonly tries: Recipe[] = [];
	constructor(readonly sandboxes: "own" | "relay" = "own") {}
	async tryRecipe(input: { commit: string; recipe: Recipe }): Promise<MachineTry> {
		this.tries.push(input.recipe);
		const checks = input.recipe.checks.map((command) =>
			/\$(?:DATABASE_URL|STRIPE_KEY|COMPOSE_PROJECT_NAME)|needs-nothing-fails/u.test(command)
				? run(command, 1, "not set here")
				: run(command, 0),
		);
		return { state: "tried", checks, snapshotId: `snap-${this.tries.length}:default`, costUsd: 0.01 };
	}
}

/** Docker that answers with postgres healthy at once, records each command, and starts nothing. */
class FakeDocker implements DockerRunner {
	readonly calls: string[] = [];
	async run(command: string, _cwd: string, _options: CommandOptions): Promise<GateRun> {
		this.calls.push(command);
		return {
			command,
			exitCode: 0,
			timedOut: false,
			durationMs: 1,
			output: command.includes(" ps ") ? '{"Service":"postgres","State":"running","Health":"healthy"}' : "",
		};
	}
	runSync(command: string): void {
		this.calls.push(command);
	}
	watch(): () => void {
		return () => undefined;
	}
}

describe("Relay's sandboxes for a signed-in machine without an E2B key (D-100, D-50)", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let queueDir: string;
	let cloud: FakeE2BCloud;
	let broker: FakeBroker;
	let commit: string;
	let logs: string[];
	let clock: number;

	function signIn(): void {
		saveRelayAccount(
			{
				server: FAKE_RELAY_SERVER,
				producerId: `producer:${"c".repeat(64)}`,
				token: FAKE_SIGN_IN_TOKEN,
				githubLogin: "dana",
				linkedAt: "2026-10-01T00:00:00.000Z",
			},
			relayAccountPath(agentDir),
		);
	}

	function open(env: NodeJS.ProcessEnv, plan: PlanState = PRO, setting = true, asked: string[] = []) {
		return openE2BMachines({
			repo,
			repoKey: "repo-key",
			queueDir,
			agentDir,
			env,
			kernel: KERNEL,
			fetch: broker.fetch,
			// The broker's clock: each request to it is half a minute of a sandbox's life.
			now: () => clock,
			log: (line) => logs.push(line),
			relay: async () => {
				asked.push("relay");
				return relaySandboxAccess({ agentDir, setting, plan, fetch: broker.fetch });
			},
		});
	}

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "understand-relay-")));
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
		broker = new FakeBroker(cloud);
		const answer = broker.fetch;
		clock = Date.UTC(2026, 9, 25, 9, 0);
		(broker as { fetch: typeof answer }).fetch = async (input, init) => {
			if (new URL(input).origin === FAKE_RELAY_SERVER) clock += 30_000;
			return answer(input, init);
		};
		logs = [];
	});

	afterEach(() => {
		cloud.stopAll();
		removeFakeCloud(root);
	});

	it("tries the recipe in Relay's sandboxes with the sign-in alone, and counts their minutes, not dollars", async () => {
		signIn();
		const opened = await open({});
		if (!("machines" in opened)) throw new Error(opened.unavailable);
		const machines = opened.machines;
		expect(machines.sandboxes).toBe("relay");
		const tried = await machines.tryRecipe({
			commit,
			recipe: recipe({ setup: ["printf ready > .installed"], checks: ['test "$(cat .installed)" = ready'] }),
		});
		if (tried.state !== "tried") throw new Error(tried.why);
		expect(tried.checks.map((each) => each.exitCode)).toEqual([0]);
		expect(tried.snapshotId).toBe("snap-sbx-1:default");
		// The check's minute as the service booked it, and the build's (which it does not report) from its time here.
		expect(tried).toMatchObject({ costUsd: 0, minutes: 2, estimated: true });
		// This machine sent the service its sign-in alone; Relay's E2B key never left the service.
		expect(broker.calls.map((call) => call.path)).toEqual([
			"/templates",
			"/templates/tpl-1",
			"/checks",
			"/checks/chk-sbx-2/finish",
		]);
		expect(broker.calls.every((call) => call.authorization === `Bearer ${FAKE_SIGN_IN_TOKEN}`)).toBe(true);
		// A template there serves no queue task (those work in E2B only with the person's key), so it carries no runtime.
		expect(cloud.processes.some((process) => (process.args.at(-1) ?? "").includes("relay-kernel.tar.gz"))).toBe(
			false,
		);
		expect([...cloud.sandboxes.values()].every((sandbox) => sandbox.killed)).toBe(true);
		// Relay's service keeps its own templates: nothing here can delete one, and one is taken as kept.
		expect(machines.dropSnapshot).toBeUndefined();
		expect(machines.hasSnapshot?.("snap-anything:default")).toBe(true);
	});

	it("uses the person's own E2B key first when it is set, and does not ask about Relay's sandboxes", async () => {
		signIn();
		const asked: string[] = [];
		const opened = await open(OWN_KEY, PRO, true, asked);
		if (!("machines" in opened)) throw new Error(opened.unavailable);
		expect(opened.machines.sandboxes).toBe("own");
		expect(asked).toEqual([]);
	});

	it("says in plain words why neither can be used: signed out, the plan, the setting", async () => {
		const tail = ", so it could not be tried in a clean machine";
		expect(await open({})).toEqual({
			unavailable: `no E2B key is set (E2B_API_KEY) and this machine is not signed in to Relay, whose sandboxes it could use (/account login)${tail}`,
		});
		signIn();
		expect(await open({}, FREE)).toEqual({
			unavailable: `no E2B key is set (E2B_API_KEY) and this account's plan does not include Relay's sandboxes${tail}`,
		});
		expect(await open({}, { plan: FREE_PLAN, freshness: "offline" })).toEqual({
			unavailable: `no E2B key is set (E2B_API_KEY) and Relay could not be reached to ask whether this account's plan includes its sandboxes${tail}`,
		});
		expect(await open({}, PRO, false)).toEqual({
			unavailable: `no E2B key is set (E2B_API_KEY) and Relay's sandboxes are off in settings (sandboxChecks)${tail}`,
		});
		expect(broker.calls).toEqual([]);
	});

	it("keeps a record of Relay's sandboxes that hands attempts no snapshot, and makes it again in the person's account once their key is set", async () => {
		signIn();
		const env: NodeJS.ProcessEnv = {};
		const snapshots = new RunnableSnapshots({ machines: () => open(env), log: (line) => logs.push(line) });
		const ask = () => snapshots.runnableFor({ repo, projectKey: "local/repo", commit, queueDir, budgetLeftUsd: 5 });
		const first = await ask();
		expect(first).toMatchObject({
			made: true,
			runnable: { ok: true, checks: ["make test"], setup: ["make install"] },
		});
		// An attempt cannot start from a snapshot in Relay's sandboxes, so none is handed on, and Relay's arms stay here.
		expect(first.runnable.snapshotId).toBeUndefined();
		const record = readSnapshotRecord(queueDir) as SnapshotRecord;
		expect(record).toMatchObject({
			sandboxes: "relay",
			snapshotId: "snap-sbx-1:default",
			machines: { usd: 0, minutes: 2, estimated: true },
		});
		const said = describeRecord(record, undefined).join("\n");
		expect(said).toContain("Tried in: Relay's sandboxes, on your plan's sandbox minutes (no E2B key is set here)");
		expect(said).toContain(
			"It cost: $0.00, and about 2 minutes of your plan's sandbox minutes (an estimate: Relay's sandbox service does not report a template build's minutes, so the time it took is counted)",
		);
		expect(
			logs.some((line) =>
				line.startsWith("trying this repository's setup and checks in a clean machine in Relay's sandboxes"),
			),
		).toBe(true);

		expect(await ask()).toMatchObject({ reused: true, costUsd: 0 });

		Object.assign(env, OWN_KEY);
		const own = await ask();
		expect(own).toMatchObject({
			made: true,
			stale: "it was tried in Relay's sandboxes, and your own E2B key is set here now, so attempts can start from a snapshot in your account",
			runnable: { ok: true, snapshotId: expect.stringMatching(/^snap-sbx-\d+:default$/u) },
		});
		expect(readSnapshotRecord(queueDir)).toMatchObject({
			sandboxes: "own",
			older: { snapshotId: "snap-sbx-1:default", sandboxes: "relay" },
			machines: { estimated: false },
		});
		expect(describeRecord(readSnapshotRecord(queueDir) as SnapshotRecord, undefined)).toContain(
			"Tried in: your own E2B account (E2B_API_KEY)",
		);
		// Relay's snapshot is the service's to keep or delete: a newer one of the person's own puts it out of the record,
		// and it is never deleted from here.
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(
			join(repo, ".relay", "blueprint.yaml"),
			"initialize:\n  - make install\n  - 'true'\ntest:\n  - make test\n",
		);
		expect(await ask()).toMatchObject({ made: true });
		expect(readSnapshotRecord(queueDir)?.older).toMatchObject({ sandboxes: "own" });
		expect(cloud.snapshots.has("snap-sbx-1:default")).toBe(true);
		expect(cloud.apiCalls.some((call) => call.method === "DELETE" && call.path.startsWith("/templates/"))).toBe(
			false,
		);
	});
});

describe("checks that need the person's environment, the blueprint's secrets or its services (D-100)", () => {
	let root: string;
	let repo: string;
	let queueDir: string;
	let commit: string;
	let logs: string[];

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "understand-here-")));
		repo = join(root, "repo");
		queueDir = join(root, "agent", "supervisor", "local", "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		gitIn(repo, "config", "user.name", "Test");
		gitIn(repo, "config", "user.email", "test@example.com");
		gitIn(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "shop\n");
		writeFileSync(join(repo, "compose.yaml"), "services:\n  postgres:\n    image: postgres\n");
		gitIn(repo, "add", "-A");
		gitIn(repo, "commit", "-q", "-m", "base");
		commit = gitIn(repo, "rev-parse", "HEAD");
		logs = [];
	});

	afterEach(() => {
		removeFakeCloud(root);
	});

	async function snapshot(checks: string[], here: HereChecks, over: Partial<Recipe> = {}) {
		const machines = new NoEnvMachines();
		const made = await makeSnapshot(
			{ commit, recipe: recipe({ checks, ...over }), files: {}, contextDir: repo },
			{ machines, here, budgetLeftUsd: 5, log: (line) => logs.push(line) },
		);
		if ("trouble" in made) throw new Error(made.trouble);
		return { record: made.record, machines };
	}

	it("tries a check that failed in the clean machine once more here with the person's relay env, keeps it, and keeps no value", async () => {
		const needsDb = 'test -n "$DATABASE_URL" && echo "connected to $DATABASE_URL"';
		const here = queueChecksHere({ repo, queueDir, env: { DATABASE_URL: SECRET } });
		const { record } = await snapshot([needsDb, "true"], here);
		expect(record).toMatchObject({
			ok: true,
			checks: [needsDb, "true"],
			leftOut: [],
			ranHere: [{ command: needsDb, gives: "your environment variables from relay env (DATABASE_URL)" }],
			envNames: ["DATABASE_URL"],
		});
		expect(record.tries[0]?.hereRuns).toMatchObject([{ command: needsDb, passed: true, outcome: "passed" }]);
		expect(JSON.stringify(record)).not.toContain("hunter2");
		expect(describeRecord(record, undefined)).toContain(
			`Only on this machine: ${needsDb}, with your environment variables from relay env (DATABASE_URL), which a clean machine never gets`,
		);
		expect(logs).toContain(
			`trying \`${needsDb}\` once more in a clean checkout on this machine, with your environment variables from relay env (DATABASE_URL): a clean machine never gets them`,
		);
		// The clean checkout here is gone again.
		expect(gitIn(repo, "worktree", "list").split("\n")).toHaveLength(1);
	});

	it("leaves out a check that fails here too, with both reasons, and takes the values out of what it printed", async () => {
		const failing = 'echo "could not reach $DATABASE_URL" && exit 3';
		const here = queueChecksHere({ repo, queueDir, env: { DATABASE_URL: SECRET } });
		const { record } = await snapshot([failing, "true"], here);
		expect(record.ok).toBe(true);
		expect(record.leftOut).toEqual([
			{
				command: failing,
				why: "exit 1 in a clean machine, and exit 3 on this machine with your environment variables from relay env (DATABASE_URL)",
			},
		]);
		expect(record.tries[0]?.hereRuns?.[0]?.output).toContain("could not reach [redacted]");
		writeFileSync(join(root, "kept.json"), JSON.stringify(record));
		expect(readFileSync(join(root, "kept.json"), "utf8")).not.toContain("hunter2");
	});

	it("starts the blueprint's services here for a test that needs them, and only for the tests", async () => {
		const docker = new FakeDocker();
		const test = 'test -n "$COMPOSE_PROJECT_NAME"';
		const here = queueChecksHere({ repo, queueDir, env: {}, docker });
		const services = [{ name: "postgres", start: "docker compose -f compose.yaml up -d postgres" }];
		expect(here.gives(recipe({ services, tests: [test] }), "true")).toBeUndefined();
		const { record } = await snapshot([test, "true"], here, { services, tests: [test] });
		expect(record).toMatchObject({
			ok: true,
			checks: [test, "true"],
			ranHere: [{ command: test, gives: "the blueprint's services (postgres), started with Docker" }],
		});
		expect(record.envNames).toBeUndefined();
		expect(docker.calls).toContain("docker compose -f compose.yaml up -d postgres");
		expect(docker.calls.some((command) => command.includes(" down "))).toBe(true);
	});

	it("gives a test the blueprint's secrets from this machine's environment, names them and never keeps their values", async () => {
		const previous = process.env.STRIPE_KEY;
		process.env.STRIPE_KEY = "sk_test_never_kept_123";
		try {
			const test = 'test -n "$STRIPE_KEY" && echo "key $STRIPE_KEY" && exit 2';
			const here = queueChecksHere({ repo, queueDir, env: {}, processEnv: process.env });
			const { record } = await snapshot([test, "true"], here, { secrets: ["STRIPE_KEY"] });
			expect(record.leftOut[0]?.why).toBe(
				"exit 1 in a clean machine, and exit 2 on this machine with the blueprint's secrets (STRIPE_KEY)",
			);
			expect(JSON.stringify(record)).not.toContain("sk_test_never_kept_123");
		} finally {
			if (previous === undefined) delete process.env.STRIPE_KEY;
			else process.env.STRIPE_KEY = previous;
		}
	});

	it("does not try a check here that needs nothing this machine has", async () => {
		const tried: string[][] = [];
		const here: HereChecks = {
			envNames: [],
			gives: () => undefined,
			run: async ({ checks }) => {
				tried.push(checks);
				return [];
			},
		};
		const { record } = await snapshot(["needs-nothing-fails", "true"], here);
		expect(tried).toEqual([]);
		expect(record.leftOut).toEqual([{ command: "needs-nothing-fails", why: "exit 1 in a clean machine" }]);
		expect(record.ranHere).toBeUndefined();
	});

	it("says why a check could not be tried here when the setup fails on this machine", async () => {
		const here = queueChecksHere({ repo, queueDir, env: { DATABASE_URL: SECRET } });
		const { record } = await snapshot(['test -n "$DATABASE_URL"', "true"], here, { setup: ["exit 9"] });
		expect(record.leftOut[0]?.why).toBe(
			"exit 1 in a clean machine, and it could not be tried on this machine: its setup failed on this machine at `exit 9`",
		);
	});

	it("never sends a value to the clean machine in E2B", async () => {
		const agentDir = join(root, "agent");
		const cloud = new FakeE2BCloud(join(root, "cloud"));
		try {
			const machines = new E2BCleanMachines({
				repo,
				repoKey: "repo-key",
				queueDir,
				agentDir,
				api: new E2BApi({ key: FAKE_E2B_KEY, baseUrl: FAKE_E2B_API, fetch: cloud.fetch }),
				kernel: KERNEL,
				fetch: cloud.fetch,
			});
			const needsDb = 'test -n "$DATABASE_URL"';
			const made = await makeSnapshot(
				{ commit, recipe: recipe({ checks: [needsDb, "true"] }), files: {}, contextDir: repo },
				{ machines, here: queueChecksHere({ repo, queueDir, env: { DATABASE_URL: SECRET } }), budgetLeftUsd: 5 },
			);
			if ("trouble" in made) throw new Error(made.trouble);
			expect(made.record.ranHere?.map((each) => each.command)).toEqual([needsDb]);
			for (const process of cloud.processes) {
				expect(JSON.stringify(process)).not.toContain("hunter2");
			}
		} finally {
			cloud.stopAll();
		}
	});
});

describe("what the clean machines cost, measured where E2B says (D-100)", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let queueDir: string;
	let cloud: FakeE2BCloud;
	let commit: string;
	let clock: number;

	/** The fake E2B, where each command a sandbox runs takes half a minute and a snapshot two. */
	function timed(sizeKnown = true): (input: string, init?: RequestInit) => Promise<Response> {
		return async (input, init = {}) => {
			const url = new URL(input);
			if (url.pathname === "/process.Process/Start") clock += 30_000;
			if (url.pathname.endsWith("/snapshots")) clock += 120_000;
			if (!sizeKnown && (init.method ?? "GET") === "GET" && /^\/sandboxes\/[^/]+$/u.test(url.pathname)) {
				return new Response("{}", { status: 500 });
			}
			return cloud.fetch(input, init);
		};
	}

	function machines(fetch: (input: string, init?: RequestInit) => Promise<Response>): E2BCleanMachines {
		return new E2BCleanMachines({
			repo,
			repoKey: "repo-key",
			queueDir,
			agentDir,
			api: new E2BApi({ key: FAKE_E2B_KEY, baseUrl: FAKE_E2B_API, fetch }),
			kernel: KERNEL,
			fetch,
			now: () => clock,
		});
	}

	/** How long each sandbox ran by the fake's clock: half a minute a command, two minutes a snapshot. */
	function secondsOf(sandbox: string): number {
		const commands = cloud.processes.filter((process) => process.sandbox === sandbox).length;
		return commands * 30 + (cloud.snapshots.has(`snap-${sandbox}:default`) ? 120 : 0);
	}

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "understand-cost-")));
		repo = join(root, "repo");
		agentDir = join(root, "agent");
		queueDir = join(agentDir, "supervisor", "local", "repo");
		mkdirSync(agentDir, { recursive: true });
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		gitIn(repo, "config", "user.name", "Test");
		gitIn(repo, "config", "user.email", "test@example.com");
		gitIn(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "README.md"), "shop\n");
		gitIn(repo, "add", "-A");
		gitIn(repo, "commit", "-q", "-m", "base");
		commit = gitIn(repo, "rev-parse", "HEAD");
		cloud = new FakeE2BCloud(join(root, "cloud"));
		clock = Date.UTC(2026, 9, 25, 9, 0);
	});

	afterEach(() => {
		cloud.stopAll();
		removeFakeCloud(root);
	});

	it("prices the template build and the check at the size E2B reported, for as long as each ran, and says it is measured", async () => {
		const tried = await machines(timed()).tryRecipe({
			commit,
			recipe: recipe({ setup: ["true"], checks: ["true"] }),
		});
		if (tried.state !== "tried") throw new Error(tried.why);
		const size = { cpuCount: 2, memoryMB: 1024 };
		const expected = sandboxUsd(secondsOf("sbx-1"), size) + sandboxUsd(secondsOf("sbx-2"), size);
		expect(secondsOf("sbx-1")).toBeGreaterThan(120);
		expect(tried.costUsd).toBeCloseTo(expected, 6);
		expect(tried.estimated).toBeUndefined();
		expect(tried.minutes).toBeUndefined();
	});

	it("falls back to E2B's base size when E2B does not say, and marks the cost as an estimate", async () => {
		const tried = await machines(timed(false)).tryRecipe({
			commit,
			recipe: recipe({ setup: ["true"], checks: ["true"] }),
		});
		if (tried.state !== "tried") throw new Error(tried.why);
		const expected =
			sandboxUsd(secondsOf("sbx-1"), DEFAULT_SANDBOX_SIZE) + sandboxUsd(secondsOf("sbx-2"), DEFAULT_SANDBOX_SIZE);
		expect(tried.costUsd).toBeCloseTo(expected, 6);
		expect(tried.estimated).toBe(true);
	});

	it("keeps whether it is measured in the record, and `relay queue runnable` says which", async () => {
		const snapshots = new RunnableSnapshots({ machines: async () => ({ machines: machines(timed()) }) });
		writeFileSync(join(repo, "Makefile"), "test:\n\ttrue\n");
		gitIn(repo, "add", "-A");
		gitIn(repo, "commit", "-q", "-m", "make");
		const answer = await snapshots.runnableFor({
			repo,
			projectKey: "local/repo",
			commit: gitIn(repo, "rev-parse", "HEAD"),
			queueDir,
			budgetLeftUsd: 5,
		});
		expect(answer.made).toBe(true);
		const record = readSnapshotRecord(queueDir) as SnapshotRecord;
		expect(record.machines).toMatchObject({ estimated: false });
		expect(record.machines?.usd).toBeGreaterThan(0);
		expect(describeRecord(record, undefined)).toContain(
			`It cost: ${usdText(record.costUsd)} (measured: each machine's size as E2B reported it, for as long as it ran, at E2B's published prices)`,
		);
		expect(describeRecord({ ...record, machines: { usd: record.costUsd, estimated: true } }, undefined)).toContain(
			`It cost: about ${usdText(record.costUsd)} (an estimate: E2B did not report a machine's size, so its base size was assumed, at E2B's published prices)`,
		);
	});
});

describe("one older snapshot per repository (D-100)", () => {
	let root: string;
	let repo: string;
	let agentDir: string;
	let queueDir: string;
	let cloud: FakeE2BCloud;
	let logs: string[];

	/** The main checkout's blueprint with a setup of its own, so each version is a new snapshot. */
	function blueprint(version: number): string {
		mkdirSync(join(repo, ".relay"), { recursive: true });
		writeFileSync(join(repo, ".relay", "blueprint.yaml"), `initialize:\n  - echo v${version}\ntest:\n  - "true"\n`);
		return gitIn(repo, "rev-parse", "HEAD");
	}

	function kept(): string[] {
		const file = join(agentDir, "e2b", "templates.json");
		return existsSync(file)
			? (JSON.parse(readFileSync(file, "utf8")) as { snapshotId: string }[]).map((entry) => entry.snapshotId)
			: [];
	}

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "understand-older-")));
		repo = join(root, "repo");
		agentDir = join(root, "agent");
		queueDir = join(agentDir, "supervisor", "local", "repo");
		mkdirSync(agentDir, { recursive: true });
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		gitIn(repo, "config", "user.name", "Test");
		gitIn(repo, "config", "user.email", "test@example.com");
		gitIn(repo, "config", "commit.gpgsign", "false");
		writeFileSync(join(repo, "Makefile"), "test:\n\ttrue\n");
		gitIn(repo, "add", "-A");
		gitIn(repo, "commit", "-q", "-m", "base");
		cloud = new FakeE2BCloud(join(root, "cloud"));
		logs = [];
	});

	afterEach(() => {
		cloud.stopAll();
		removeFakeCloud(root);
	});

	it("keeps the one before as the older snapshot, and deletes the one before that in the person's E2B account", async () => {
		const snapshots = new RunnableSnapshots({
			machines: () =>
				openE2BMachines({
					repo,
					repoKey: "repo-key",
					queueDir,
					agentDir,
					env: OWN_KEY,
					kernel: KERNEL,
					fetch: cloud.fetch,
				}),
			log: (line) => logs.push(line),
		});
		const ids: string[] = [];
		for (const version of [1, 2, 3]) {
			const answer = await snapshots.runnableFor({
				repo,
				projectKey: "local/repo",
				commit: blueprint(version),
				queueDir,
				budgetLeftUsd: 5,
			});
			ids.push(answer.runnable.snapshotId ?? "");
		}
		expect(new Set(ids).size).toBe(3);
		const [first, second, third] = ids as [string, string, string];
		expect(readSnapshotRecord(queueDir)).toMatchObject({ snapshotId: third, older: { snapshotId: second } });
		// The queue's own rule keeps three per repository; Understand keeps the newest and one older.
		expect(cloud.snapshots.has(first)).toBe(false);
		expect(cloud.snapshots.has(second)).toBe(true);
		expect(kept()).toEqual([second, third]);
		expect(logs).toContain(`deleted the older snapshot ${first} from your E2B account`);
		expect(
			cloud.apiCalls.some((call) => call.method === "DELETE" && call.path === `/templates/${first.split(":")[0]}`),
		).toBe(true);
		expect(recordPath(queueDir)).toBe(join(queueDir, "runnable.json"));
	});

	it("never deletes a snapshot in Relay's sandboxes, and keeps one only as the older", () => {
		const at = "2026-10-20T00:00:00.000Z";
		const base = {
			version: 1 as const,
			recipe: 2,
			at,
			commit: "c".repeat(40),
			ok: true,
			systemPackages: [],
			setup: [],
			checks: ["true"],
			leftOut: [],
			from: "detected" as const,
			read: "Makefile",
			files: {},
			repaired: false,
			tries: [],
			costUsd: 0,
		};
		const saved: SnapshotRecord = {
			...base,
			snapshotId: "own-2:default",
			sandboxes: "own",
			older: { snapshotId: "relay-1:default", sandboxes: "relay", at },
		};
		const made = withOlder({ ...base, snapshotId: "own-3:default", sandboxes: "own" }, saved);
		expect(made.record.older).toEqual({ snapshotId: "own-2:default", sandboxes: "own", at });
		expect(made.drop).toEqual([{ snapshotId: "relay-1:default", sandboxes: "relay", at }]);
		// The same snapshot made again keeps what it kept, and drops nothing.
		const same = withOlder({ ...base, snapshotId: "own-2:default", sandboxes: "own" }, saved);
		expect(same.record.older?.snapshotId).toBe("relay-1:default");
		expect(same.drop).toEqual([]);
	});
});
