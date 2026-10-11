/**
 * The snapshot's sandbox block (PRO-03): each queue's CURRENT template key, worked out with the check runner's own
 * `templateKey` from this machine's git, and how its checks ran, counted from the run logs. Keys and counts only, and no
 * sandbox provider is asked anything: the broker and envd clients are watched, and so is every fetch.
 *
 * The block is one of the snapshot's extensions (PRO-05's `core/fleet/extensions.ts`), so a site that has not
 * deployed it refuses it and the sync goes on without it; the last suite runs that shared path with this block.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Blueprint, QueueStore, type RepoIdentity, resolveRepoIdentity } from "@relay/supervisor";
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from "vitest";
import { sandboxChecks } from "../src/cli/queue-command.js";
import { ENV_AGENT_DIR } from "../src/config.js";
import { AuthStorage } from "../src/core/auth-storage.js";
import {
	EXTENSION_RETRY_MS,
	refusedExtensions,
	SNAPSHOT_EXTENSIONS,
	withoutExtensions,
} from "../src/core/fleet/extensions.js";
import { runRemoteLoop } from "../src/core/fleet/remote.js";
import { readRemoteState, writeRemoteSettings } from "../src/core/fleet/remote-files.js";
import { SANDBOX_WINDOW_DAYS } from "../src/core/fleet/sandbox.js";
import {
	buildFleetSnapshot,
	type FleetSnapshot,
	type FleetSnapshotServices,
	fitSnapshot,
} from "../src/core/fleet/snapshot.js";
import { ModelRegistry } from "../src/core/model-registry.js";
import { relayAccountPath, saveRelayAccount } from "../src/core/relay-account/store.js";
import { BrokerClient } from "../src/core/sandbox/broker.js";
import { templateKey } from "../src/core/sandbox/check-runner.js";
import { EnvdClient } from "../src/core/sandbox/envd.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { PanelState } from "../src/panel/state.js";

const RUN_ID = "20260919T090000Z-abcd";
const DAY_MS = 24 * 60 * 60 * 1000;
const HEX64 = /^[0-9a-f]{64}$/u;
const QUEUE_KEY = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u;

const BLUEPRINT_TEXT = [
	"initialize: npm ci",
	"maintenance: []",
	"test:",
	"  - npm test",
	"lint: []",
	"build: []",
	"services: []",
	"secrets: []",
	"runtime: node 22",
	"",
].join("\n");

function git(cwd: string, ...args: string[]): string {
	return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

function commitAll(repo: string, message: string): string {
	git(repo, "add", "-A");
	git(repo, "-c", "commit.gpgsign=false", "commit", "-q", "-m", message);
	return git(repo, "rev-parse", "HEAD");
}

/**
 * How relayevals.com names a queue's repository to its sandbox tables (apps/web lib/fleet/sandboxes.ts): the snapshot's
 * `github` when it has one, else its key. This must give what the broker was sent, or no template joins its queue.
 */
function webRepoKey(queue: { key: string; github?: string }): string {
	const name = queue.github ? `github:${queue.github.toLowerCase()}` : `local:${queue.key}`;
	return createHash("sha256").update(name).digest("hex");
}

interface Scratch {
	root: string;
	agentDir: string;
	home: string;
	repo: string;
	identity: RepoIdentity;
	key: string;
	dir: string;
	store: QueueStore;
}

async function scratchRepo(): Promise<Scratch> {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "relay-fleet-sandbox-")));
	const agentDir = join(root, "agent");
	const home = join(agentDir, "supervisor");
	const repo = join(root, "tiny");
	execFileSync("git", ["init", "-q", "-b", "main", repo]);
	git(repo, "config", "user.name", "Test");
	git(repo, "config", "user.email", "test@example.com");
	writeFileSync(join(repo, "package.json"), '{ "name": "tiny", "scripts": { "test": "true" } }\n');
	writeFileSync(join(repo, "package-lock.json"), '{ "lockfileVersion": 3, "SECRET-LOCK": 1 }\n');
	mkdirSync(join(repo, ".relay"), { recursive: true });
	writeFileSync(join(repo, ".relay", "blueprint.yaml"), BLUEPRINT_TEXT);
	commitAll(repo, "base");
	const identity = await resolveRepoIdentity(repo);
	const dir = join(home, identity.owner, identity.name);
	const store = await QueueStore.init(dir, { repo: identity, baseBranch: "main" });
	return { root, agentDir, home, repo, identity, key: `${identity.owner}/${identity.name}`, dir, store };
}

function services(scratch: Scratch): FleetSnapshotServices {
	const authStorage = AuthStorage.inMemory();
	return {
		authStorage,
		modelRegistry: ModelRegistry.inMemory(authStorage),
		settingsManager: SettingsManager.inMemory(),
		accountPath: relayAccountPath(scratch.agentDir),
		env: {},
		github: { history: async () => ({ ok: false, reason: "No GitHub in tests." }) },
		discoverDaemons: async () => [],
		state: new PanelState(scratch.home),
	};
}

function snapshotOf(scratch: Scratch, now = Date.now()): Promise<FleetSnapshot> {
	return buildFleetSnapshot({
		agentDir: scratch.agentDir,
		home: scratch.home,
		services: services(scratch),
		acks: [],
		machine: { controlEnabled: false },
		now,
	});
}

/** The key a sandboxed check of `main` would ask for, from the runner's own function and the blueprint's inputs. */
async function expectedKey(scratch: Scratch, initialize = ["npm ci"]): Promise<string> {
	return templateKey(
		scratch.repo,
		git(scratch.repo, "rev-parse", "main"),
		{ initialize, maintenance: [], gates: [] },
		"node 22",
	);
}

function writeRun(scratch: Scratch, events: Array<Record<string, unknown>>): void {
	mkdirSync(join(scratch.dir, "runs", RUN_ID), { recursive: true });
	writeFileSync(
		join(scratch.dir, "runs", RUN_ID, "events.jsonl"),
		`${events.map((event) => JSON.stringify({ run: RUN_ID, ...event })).join("\n")}\n`,
	);
}

/** Every string in a value, however deep. */
function strings(value: unknown): string[] {
	if (typeof value === "string") return [value];
	if (Array.isArray(value)) return value.flatMap(strings);
	if (value && typeof value === "object") return Object.values(value).flatMap(strings);
	return [];
}

describe("the snapshot's sandbox block", () => {
	let scratch: Scratch;
	let fetchSpy: MockInstance<typeof globalThis.fetch>;
	const brokerCalls: string[] = [];

	beforeEach(async () => {
		scratch = await scratchRepo();
		brokerCalls.length = 0;
		fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
			throw new Error("the sandbox block must not reach the network");
		});
		for (const method of [
			"prepareTemplate",
			"templateReady",
			"templateFailed",
			"startCheck",
			"finishCheck",
		] as const) {
			vi.spyOn(BrokerClient.prototype, method).mockImplementation(async () => {
				brokerCalls.push(`broker.${method}`);
				throw new Error("no sandbox provider may be asked");
			});
		}
		for (const method of ["upload", "download", "run"] as const) {
			vi.spyOn(EnvdClient.prototype, method).mockImplementation(async () => {
				brokerCalls.push(`envd.${method}`);
				throw new Error("no sandbox may be driven");
			});
		}
	});

	afterEach(() => {
		vi.restoreAllMocks();
		rmSync(scratch.root, { recursive: true, force: true });
	});

	it("holds each queue's current template key and its check counts: keys and counts only, and nothing is asked of a sandbox", async () => {
		await scratch.store.addTask({ title: "Fix the login", brief: "SECRET-BRIEF" });
		const now = Date.now();
		const at = (daysAgo: number) => new Date(now - daysAgo * DAY_MS).toISOString();
		writeRun(scratch, [
			{ ts: at(40), type: "run.started", model: "p/worker" },
			// Outside the window: counted by nobody.
			{ ts: at(40), type: "check.sandbox", taskId: "t0001", attempt: 1, sandboxId: "sbx-old", minutes: 3 },
			{ ts: at(2), type: "check.sandbox", taskId: "t0001", attempt: 1, sandboxId: "sbx-1", minutes: 2 },
			{ ts: at(2), type: "check.sandbox", taskId: "t0001", attempt: 2, sandboxId: "sbx-2", minutes: 1 },
			{
				ts: at(1),
				type: "check.fallback",
				taskId: "t0001",
				attempt: 3,
				reason: `the blueprint names secrets (SECRET_TOKEN), in ${scratch.repo}`,
			},
			{
				ts: at(1),
				type: "check.fallback",
				taskId: "t0001",
				attempt: 4,
				reason: "SECRET-QUOTA sandbox minutes are used up",
				quotaExhausted: true,
			},
			// D-69: a check that fell back from the team's own runner, and one that ran on it, are no sandbox's.
			{
				ts: at(1),
				type: "check.fallback",
				taskId: "t0001",
				attempt: 5,
				reason: "devbox could not be reached: ssh: connect to host devbox port 22: Connection refused",
				runner: "ssh",
			},
			{
				ts: at(1),
				type: "check.runner",
				taskId: "t0001",
				attempt: 6,
				kind: "ssh",
				target: "devbox",
				durationMs: 1200,
			},
		]);

		const snapshot = await snapshotOf(scratch, now);

		expect(snapshot.sandbox).toEqual({
			days: SANDBOX_WINDOW_DAYS,
			queues: [
				{ key: scratch.key, templateKey: await expectedKey(scratch), sandboxed: 2, fellBack: 2, quotaExhausted: 1 },
			],
		});
		// Keys and counts only. The one name is the queue's key, which the snapshot already carries.
		const block = snapshot.sandbox;
		for (const text of strings(block)) expect(text).toMatch(new RegExp(`${HEX64.source}|${QUEUE_KEY.source}`, "u"));
		expect(block?.queues.map((queue) => queue.key)).toEqual(snapshot.queues.map((queue) => queue.key));
		const body = JSON.stringify(block);
		for (const leak of [
			scratch.root,
			scratch.repo,
			"SECRET",
			"npm ci",
			"package-lock",
			"node 22",
			"sbx-",
			"devbox",
		]) {
			expect(body).not.toContain(leak);
		}
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(brokerCalls).toEqual([]);
	});

	it("follows the base branch's lockfiles and the blueprint's initialize, and nothing else, so a stale template shows", async () => {
		const first = (await snapshotOf(scratch)).sandbox?.queues[0]?.templateKey;
		expect(first).toBe(await expectedKey(scratch));
		expect(first).toMatch(HEX64);

		// A commit that touches no lockfile keeps the key: the template still serves.
		writeFileSync(join(scratch.repo, "README.md"), "docs\n");
		commitAll(scratch.repo, "docs");
		expect((await snapshotOf(scratch)).sandbox?.queues[0]?.templateKey).toBe(first);

		// A lockfile changed in the working tree, or on another branch, is not what a check of the base would install.
		git(scratch.repo, "checkout", "-q", "-b", "relay/t0001");
		writeFileSync(join(scratch.repo, "package-lock.json"), '{ "lockfileVersion": 3, "branch": 1 }\n');
		commitAll(scratch.repo, "a task's lockfile");
		writeFileSync(join(scratch.repo, "package-lock.json"), '{ "lockfileVersion": 3, "unsaved": 1 }\n');
		expect((await snapshotOf(scratch)).sandbox?.queues[0]?.templateKey).toBe(first);
		git(scratch.repo, "checkout", "-q", "--", "package-lock.json");
		git(scratch.repo, "checkout", "-q", "main");

		// The base branch's lockfile moved: the stored template is stale, and the next sandboxed run rebuilds it.
		writeFileSync(join(scratch.repo, "package-lock.json"), '{ "lockfileVersion": 3, "moved": 1 }\n');
		commitAll(scratch.repo, "bump");
		const moved = (await snapshotOf(scratch)).sandbox?.queues[0]?.templateKey;
		expect(moved).toBe(await expectedKey(scratch));
		expect(moved).not.toBe(first);

		// So does a new `initialize`, read from the blueprint as the run reads it.
		writeFileSync(
			join(scratch.repo, ".relay", "blueprint.yaml"),
			BLUEPRINT_TEXT.replace("initialize: npm ci", "initialize: npm install"),
		);
		const reinstalled = (await snapshotOf(scratch)).sandbox?.queues[0]?.templateKey;
		expect(reinstalled).toBe(await expectedKey(scratch, ["npm install"]));
		expect(reinstalled).not.toBe(moved);
		expect(fetchSpy).not.toHaveBeenCalled();
		expect(brokerCalls).toEqual([]);
	});

	it("says why a queue has no key, with its counts still whole", async () => {
		rmSync(join(scratch.repo, ".relay", "blueprint.yaml"));
		expect((await snapshotOf(scratch)).sandbox?.queues[0]).toEqual({
			key: scratch.key,
			keyMissing: "no_blueprint",
			sandboxed: 0,
			fellBack: 0,
			quotaExhausted: 0,
		});

		writeFileSync(join(scratch.repo, ".relay", "blueprint.yaml"), "initialize: [unclosed\n");
		expect((await snapshotOf(scratch)).sandbox?.queues[0]?.keyMissing).toBe("unreadable");

		writeFileSync(join(scratch.repo, ".relay", "blueprint.yaml"), BLUEPRINT_TEXT);
		const queueFile = join(scratch.dir, "queue.json");
		writeFileSync(
			queueFile,
			JSON.stringify({ ...JSON.parse(readFileSync(queueFile, "utf8")), baseBranch: "origin/never-fetched" }),
		);
		expect((await snapshotOf(scratch)).sandbox?.queues[0]?.keyMissing).toBe("no_base");
		expect(fetchSpy).not.toHaveBeenCalled();
	});

	it("drops the entry of a queue dropped to fit the body limit", () => {
		const queue = (key: string, bytes: number) => ({
			key,
			name: key,
			counts: { queued: 0, running: 0, verified: 0, parked: 0, removed: 0 },
			blueprint: "missing" as const,
			policy: {},
			effective: { autonomy: "propose" as const, autonomyFrom: "default" as const },
			openPullRequests: 0,
			monthUsd: 0,
			tasks: [],
			runs: [],
			pad: "x".repeat(bytes),
		});
		const snapshot = {
			schema: "relay.fleet.snapshot/1",
			sentAt: 0,
			machine: { relayVersion: "0", platform: "x", controlEnabled: false, daemons: 0, queueRunsLive: 0 },
			queues: [queue("octo/recent", 100), queue("octo/old", 5000)],
			spend: { todayUsd: 0, weekUsd: 0, monthUsd: 0, byRepo: {}, byModel: {}, daily: [] },
			ceilings: {},
			indicators: [],
			models: { tiers: {}, providers: [], scoreboard: [] },
			learning: { enabled: false, entries: 0, byKind: {}, snapshots: 0, writes30d: 0 },
			experiments: [],
			acks: [],
			sandbox: {
				days: 30,
				queues: [
					{ key: "octo/recent", keyMissing: "no_blueprint", sandboxed: 0, fellBack: 0, quotaExhausted: 0 },
					{ key: "octo/old", keyMissing: "no_blueprint", sandboxed: 0, fellBack: 0, quotaExhausted: 0 },
				],
			},
		} as unknown as FleetSnapshot;
		const fitted = fitSnapshot(snapshot, 2500);
		expect(fitted.queues.map((each) => each.key)).toEqual(["octo/recent"]);
		expect(fitted.sandbox?.queues.map((each) => each.key)).toEqual(["octo/recent"]);
	});
});

describe("the repository key relayevals.com hashes", () => {
	let root: string;
	let previousAgentDir: string | undefined;

	beforeEach(() => {
		root = realpathSync(mkdtempSync(join(tmpdir(), "relay-fleet-sandbox-key-")));
		previousAgentDir = process.env[ENV_AGENT_DIR];
		process.env[ENV_AGENT_DIR] = join(root, "agent");
		saveRelayAccount(
			{
				server: "https://relay.test",
				producerId: `producer:${"c".repeat(64)}`,
				token: "tok_test",
				githubLogin: "octo",
				linkedAt: "2026-09-19T00:00:00.000Z",
			},
			relayAccountPath(join(root, "agent")),
		);
	});

	afterEach(() => {
		if (previousAgentDir === undefined) delete process.env[ENV_AGENT_DIR];
		else process.env[ENV_AGENT_DIR] = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	});

	const BLUEPRINT: Blueprint = {
		initialize: [],
		maintenance: [],
		test: [],
		lint: [],
		build: [],
		browserTests: [],
		services: [],
		secrets: [],
		scope: { allow: ["**"], deny: [] },
		junit: {},
	};

	/** The key the check runner sends the broker for this repository. Building the runner asks nothing of anyone. */
	function brokerRepoKey(identity: RepoIdentity): string {
		const checks = sandboxChecks({
			identity,
			dir: join(root, "queue"),
			blueprint: BLUEPRINT,
			settingsManager: SettingsManager.inMemory(),
			onMinutes: () => {},
		});
		expect(checks.runner).toBeDefined();
		return (checks.runner as unknown as { options: { repoKey: string } }).options.repoKey;
	}

	it("is the one the broker is sent, for a GitHub repository and for a local one", () => {
		const github: RepoIdentity = { owner: "Octo", name: "App", path: join(root, "app"), github: "Octo/App" };
		expect(webRepoKey({ key: `${github.owner}/${github.name}`, github: github.github })).toBe(brokerRepoKey(github));
		expect(brokerRepoKey(github)).toBe(createHash("sha256").update("github:octo/app").digest("hex"));

		const local: RepoIdentity = { owner: "local", name: "tiny-1234abcd", path: join(root, "tiny") };
		expect(webRepoKey({ key: `${local.owner}/${local.name}` })).toBe(brokerRepoKey(local));
		expect(brokerRepoKey(local)).toBe(createHash("sha256").update("local:local/tiny-1234abcd").digest("hex"));
	});
});

describe("the sandbox block as a snapshot extension", () => {
	it("is listed, owns the `sandbox` field and everything in it, and strips nothing else", () => {
		expect(SNAPSHOT_EXTENSIONS.map((extension) => extension.name)).toContain("sandbox");
		expect(refusedExtensions(["sandbox"])).toEqual(["sandbox"]);
		expect(refusedExtensions(["sandbox.queues[].templateKey"])).toEqual(["sandbox"]);
		expect(refusedExtensions(["sandboxes"])).toEqual([]);
		const whole = {
			schema: "relay.fleet.snapshot/1",
			queues: [{ key: "octo/app", runs: [{ id: "r1", usage: { turns: 1 } }], tasks: [] }],
			usage: { from: "2026-09-01" },
			sandbox: { days: 30, queues: [] },
			acks: [],
		} as unknown as FleetSnapshot;
		const without = withoutExtensions(whole, ["sandbox"]);
		expect(without).not.toHaveProperty("sandbox");
		expect(without.usage).toEqual(whole.usage);
		expect(without.queues[0]?.runs[0]?.usage).toEqual({ turns: 1 });
		expect(whole.sandbox).toBeDefined();
	});
});

describe("a site that has not deployed the sandbox block", () => {
	let scratch: Scratch;
	let server: Server | undefined;

	beforeEach(async () => {
		scratch = await scratchRepo();
		await writeRemoteSettings(scratch.agentDir, { enabled: true, control: false });
	});

	afterEach(async () => {
		const open = server;
		server = undefined;
		if (open) await new Promise((resolve) => open.close(resolve));
		rmSync(scratch.root, { recursive: true, force: true });
	});

	/**
	 * A relayevals.com that knows PRO-05's fields and, unless `knowsSandbox`, not this one: like the site between
	 * PRO-05 and PRO-03, it refuses a snapshot carrying `sandbox` and names it as `unrecognized`.
	 */
	async function site(knowsSandbox: boolean): Promise<FleetSnapshot[]> {
		const bodies: FleetSnapshot[] = [];
		server = createServer((request: IncomingMessage, response: ServerResponse) => {
			const chunks: Buffer[] = [];
			request.on("data", (chunk: Buffer) => chunks.push(chunk));
			request.on("end", () => {
				const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as FleetSnapshot;
				bodies.push(body);
				const refused = !knowsSandbox && "sandbox" in body;
				response.writeHead(refused ? 400 : 200, { "content-type": "application/json" });
				response.end(
					JSON.stringify(
						refused
							? { error: "invalid_request", unrecognized: ["sandbox"] }
							: { commands: [], nextSyncSeconds: 30 },
					),
				);
			});
		});
		const open = server;
		await new Promise<void>((resolve) => open.listen(0, "127.0.0.1", resolve));
		saveRelayAccount(
			{
				server: `http://127.0.0.1:${(open.address() as AddressInfo).port}`,
				producerId: "p1",
				token: "tok-1",
				githubLogin: "octo",
				linkedAt: "2026-09-20T00:00:00Z",
			},
			relayAccountPath(scratch.agentDir),
		);
		return bodies;
	}

	/** Runs the loop for `ticks` syncs, the clock moving on by `steps[n]` after the n-th, else by the wait. */
	async function loop(ticks: number, steps: readonly number[] = []): Promise<string[]> {
		let clock = Date.now();
		let waits = 0;
		const log: string[] = [];
		const controller = new AbortController();
		await runRemoteLoop({
			signal: controller.signal,
			agentDir: scratch.agentDir,
			home: scratch.home,
			services: services(scratch),
			now: () => clock,
			log: (line) => log.push(line),
			sleep: async (ms) => {
				clock += steps[waits] ?? ms;
				if (++waits === ticks) controller.abort();
			},
		});
		return log;
	}

	it("syncs everything else at once without it, keeps the other extensions, and offers it again after an hour", async () => {
		const bodies = await site(false);
		const log = await loop(3, [30_000, EXTENSION_RETRY_MS + 1, 30_000]);

		expect(bodies.map((body) => "sandbox" in body)).toEqual([true, false, false, true, false]);
		// Only what the site named was left out: PRO-05's fields, which it takes, went every time.
		expect(bodies.every((body) => "usage" in body && "pricing" in body)).toBe(true);
		expect(bodies[1]?.queues.map((queue) => queue.key)).toEqual([scratch.key]);
		expect(log.filter((line) => line.includes("does not take sandbox yet"))).toHaveLength(2);
		expect((await readRemoteState(scratch.agentDir)).lastError).toBeUndefined();
	});

	it("sends it to a site that takes it, in one request per sync", async () => {
		const bodies = await site(true);
		await loop(1);
		expect(bodies).toHaveLength(1);
		expect(bodies[0]?.sandbox?.queues.map((queue) => queue.key)).toEqual([scratch.key]);
	});
});
